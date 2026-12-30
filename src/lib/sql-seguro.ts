import { pool } from "@/lib/db";

export const TABLAS_PERMITIDAS = [
  "registros",
  "registro_lineas",
  "registro_contratos",
  "registro_datos",
  "documents",
] as const;

const PROHIBIDO =
  /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|vacuum|call|do|merge|set|reset|listen|notify|lock|refresh|reindex|comment|security|begin|commit|rollback)\b/i;

/** Funciones que leen el sistema, ejecutan SQL escrito en un texto o cambian la sesión. */
const NOMBRE_PROHIBIDO =
  /^(pg_.*|lo_.*|dblink.*|information_schema|set_config|current_setting|.*_to_xml.*|ts_stat|ts_rewrite)$/;

/** Las únicas funciones que pueden ir en el sitio de una tabla. */
const FUNCIONES_TABLA = ["unnest", "generate_series"];

export type Veredicto = { ok: true; sql: string } | { ok: false; motivo: string };

type Token = { tipo: "palabra" | "nombre" | "texto" | "simbolo"; valor: string };

/**
 * Parte la consulta en tokens, con los textos y los nombres entre comillas ya
 * separados: así nada escrito dentro de un literal se confunde con SQL.
 * Devuelve `null` si hay algo que no se sabe leer con seguridad (escapes
 * E'…' y U&"…", comillas sin cerrar, $$…$$).
 */
function tokenizar(sql: string): Token[] | null {
  const patron =
    /(e'|u&['"])|('(?:[^']|'')*')|"((?:[^"]|"")*)"|([a-z_\u0080-\uffff][\w$\u0080-\uffff]*)|(\d[\d_]*\.?\d*)|\s+|([^])/giu;
  const tokens: Token[] = [];

  for (const [, escape, texto, nombre, palabra, numero, simbolo] of sql.matchAll(patron)) {
    if (escape || simbolo === "'" || simbolo === '"' || simbolo === "$") return null;
    if (texto !== undefined) tokens.push({ tipo: "texto", valor: texto });
    else if (nombre !== undefined) tokens.push({ tipo: "nombre", valor: nombre });
    else if (palabra) tokens.push({ tipo: "palabra", valor: palabra.toLowerCase() });
    else if (numero || simbolo) tokens.push({ tipo: "simbolo", valor: numero ?? simbolo });
  }
  return tokens;
}

/** Palabras que cierran la cláusula FROM: tras ellas una coma ya no separa tablas. */
const FIN_FROM = ["where", "having", "order", "limit", "offset", "fetch", "window", "union", "intersect", "except"];

/**
 * Comprueba que en cada sitio donde va una tabla (tras FROM, JOIN o una coma
 * del FROM) haya una del dominio, una CTE ya declarada o una subconsulta.
 * Devuelve el motivo del rechazo, o `null` si todo está permitido.
 */
function problemaDeTablas(tokens: Token[]): string | null {
  const permitidas = new Set<string>(TABLAS_PERMITIDAS);
  // Un nivel por paréntesis abierto; `cte` es la que se declara en él.
  type Nivel = { consulta: boolean; enFrom: boolean; cte?: string };
  const niveles: Nivel[] = [{ consulta: false, enFrom: false }];

  let esperaTabla = false;
  let enCabecera = false; // entre el WITH inicial y su SELECT
  let esperaCte = false;
  let recursiva = false;
  let cte: string | undefined;

  for (const [i, { tipo, valor }] of tokens.entries()) {
    const nivel = niveles[niveles.length - 1];
    const previo = tokens[i - 1]?.valor;
    const siguiente = tokens[i + 1]?.valor;
    // `r.limit` es una columna, no la palabra clave.
    const clave = tipo === "palabra" && previo !== "." ? valor : null;
    const esNombre = tipo === "palabra" || tipo === "nombre";
    const simbolo = tipo === "simbolo" ? valor : null;

    if (esNombre && NOMBRE_PROHIBIDO.test(valor)) {
      return "La consulta accede a objetos del sistema";
    }
    // `TABLE x` equivale a `SELECT * FROM x`.
    if (clave === "table") return "Sólo se permiten consultas SELECT";

    if (clave === "with") {
      if (i === 0) {
        enCabecera = esperaCte = true;
        continue;
      }
      // Una CTE anidada sólo vale dentro de su paréntesis: su nombre podría
      // colar fuera de él una tabla real que se llame igual.
      if (previo === "(") return "Las CTE sólo pueden ir al principio de la consulta";
    }

    if (esperaCte && esNombre) {
      if (clave === "recursive") {
        recursiva = true;
        continue;
      }
      cte = valor;
      esperaCte = false;
      if (recursiva) permitidas.add(cte);
      continue;
    }

    if (simbolo === "(" || simbolo === "[") {
      const esCuerpo =
        enCabecera && niveles.length === 1 && (previo === "as" || previo === "materialized");
      niveles.push({ consulta: false, enFrom: false, cte: esCuerpo ? cte : undefined });
      continue; // `esperaTabla` se conserva: FROM (tabla JOIN …) o FROM (SELECT …)
    }
    if (simbolo === ")" || simbolo === "]") {
      if (niveles.length === 1 || esperaTabla) return "Paréntesis mal cerrados";
      // La CTE vale a partir de aquí: dentro de su cuerpo, su nombre es la tabla real.
      if (nivel.cte !== undefined) permitidas.add(nivel.cte);
      niveles.pop();
      continue;
    }

    if (esperaTabla && clave !== "select" && clave !== "values") {
      if (clave === "lateral" || clave === "only") continue;
      if (!esNombre) return "No se entiende el FROM de la consulta";
      // `public.registros` se saltaría las vistas filtradas por usuario.
      if (siguiente === ".") return `No se puede indicar el esquema: ${valor}`;
      const esFuncion = siguiente === "(" && FUNCIONES_TABLA.includes(valor);
      if (!esFuncion && !permitidas.has(valor)) return `Tabla no permitida: ${valor}`;
      esperaTabla = false;
      continue;
    }

    if (clave === "select" || clave === "values") {
      esperaTabla = false;
      nivel.consulta = true;
      nivel.enFrom = false;
      if (niveles.length === 1) enCabecera = false;
    } else if (clave === "from") {
      const esComparacion =
        previo === "distinct" && ["is", "not"].includes(tokens[i - 2]?.valor);
      // Sin SELECT en su paréntesis es sintaxis de función: extract(year FROM fecha).
      if (nivel.consulta && !esComparacion) nivel.enFrom = esperaTabla = true;
    } else if (clave === "join") {
      esperaTabla = true;
    } else if (clave && (FIN_FROM.includes(clave) || (clave === "group" && siguiente === "by"))) {
      nivel.enFrom = false;
    } else if (simbolo === ",") {
      if (enCabecera && niveles.length === 1) esperaCte = true;
      else if (nivel.enFrom) esperaTabla = true;
    }
  }

  return niveles.length > 1 || esperaTabla ? "La consulta está incompleta" : null;
}

/**
 * Acepta una única sentencia SELECT sobre las tablas del dominio. Que no escriba
 * lo garantiza además la transacción de sólo lectura; que no lea tablas ajenas
 * ni se salte las vistas por usuario (`public.registros`) depende de aquí.
 */
export function revisarConsulta(sqlCrudo: string): Veredicto {
  const sql = sqlCrudo.trim().replace(/;\s*$/, "").trim();

  if (sql === "") return { ok: false, motivo: "La consulta está vacía" };

  // Los comentarios se miran antes: pueden esconder cualquier otra cosa.
  if (sql.includes("--") || sql.includes("/*")) {
    return { ok: false, motivo: "La consulta no puede llevar comentarios" };
  }

  if (sql.includes(";")) {
    return { ok: false, motivo: "Sólo se permite una sentencia" };
  }

  if (!/^(select|with)\b/i.test(sql)) {
    return { ok: false, motivo: "Sólo se permiten consultas SELECT" };
  }

  if (PROHIBIDO.test(sql)) {
    return { ok: false, motivo: "La consulta intenta modificar datos" };
  }

  const tokens = tokenizar(sql);
  if (!tokens) return { ok: false, motivo: "La consulta usa comillas o escapes no admitidos" };

  const problema = problemaDeTablas(tokens);
  if (problema) return { ok: false, motivo: problema };

  return { ok: true, sql };
}

export type Resultado = {
  columnas: string[];
  filas: Record<string, unknown>[];
};

const MAX_FILAS = 100;

/**
 * Vistas temporales que tapan las tablas reales con la versión ya filtrada
 * por dueño: el SQL que arma el modelo las referencia por su nombre normal
 * (`documents`, `registros`, ...) sin saber que existen, así que no hace
 * falta confiar en que él mismo acuerde filtrar por usuario — ni siquiera
 * puede evitarlo. `current_setting` (no un literal) porque el valor no se
 * puede parametrizar dentro de un `CREATE VIEW`; son vistas de sesión
 * (`pg_temp`), y la transacción siempre se deshace, así que no sobreviven
 * para la siguiente vez que el pool reutilice esta conexión.
 */
const PROPIO_Y_ACTIVO = `d.usuario_email = current_setting('app.usuario_email', true)
      AND d.eliminado_at IS NULL`;

const VISTAS_POR_USUARIO = [
  `CREATE TEMP VIEW documents AS
     SELECT d.* FROM public.documents d
      WHERE ${PROPIO_Y_ACTIVO}`,
  `CREATE TEMP VIEW registros AS
     SELECT r.* FROM public.registros r
     JOIN public.documents d ON d.id = r.document_id
    WHERE ${PROPIO_Y_ACTIVO}`,
  `CREATE TEMP VIEW registro_lineas AS
     SELECT rl.* FROM public.registro_lineas rl
     JOIN public.registros r ON r.id = rl.registro_id
     JOIN public.documents d ON d.id = r.document_id
    WHERE ${PROPIO_Y_ACTIVO}`,
  `CREATE TEMP VIEW registro_contratos AS
     SELECT rc.* FROM public.registro_contratos rc
     JOIN public.registros r ON r.id = rc.registro_id
     JOIN public.documents d ON d.id = r.document_id
    WHERE ${PROPIO_Y_ACTIVO}`,
  `CREATE TEMP VIEW registro_datos AS
     SELECT rd.* FROM public.registro_datos rd
     JOIN public.registros r ON r.id = rd.registro_id
     JOIN public.documents d ON d.id = r.document_id
    WHERE ${PROPIO_Y_ACTIVO}`,
];

/**
 * Ejecuta la consulta en una transacción de sólo lectura y con tiempo límite
 * (pasa a sólo lectura después de crear las vistas: Postgres no deja crear
 * ni siquiera las temporales en una transacción READ ONLY),
 * de modo que ni un SELECT malicioso pueda escribir ni bloquear la base; las
 * vistas temporales de arriba hacen que, además, sólo vea lo del usuario dado.
 */
export async function ejecutarConsulta(sql: string, usuarioEmail: string): Promise<Resultado> {
  const cliente = await pool.connect();
  try {
    await cliente.query("BEGIN");
    await cliente.query("SET LOCAL statement_timeout = '5s'");
    await cliente.query("SELECT set_config('app.usuario_email', $1, true)", [usuarioEmail]);
    for (const vista of VISTAS_POR_USUARIO) await cliente.query(vista);
    await cliente.query("SET TRANSACTION READ ONLY");

    const { rows, fields } = await cliente.query(`SELECT * FROM (${sql}) AS consulta LIMIT ${MAX_FILAS}`);

    return {
      columnas: fields.map((f) => f.name),
      filas: rows as Record<string, unknown>[],
    };
  } finally {
    // Siempre se deshace: la transacción es de lectura, no hay nada que conservar.
    await cliente.query("ROLLBACK").catch(() => {});
    cliente.release();
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Recoge los ids de documento que aparezcan en el resultado, para poder citarlos. */
export function documentosCitados(filas: Record<string, unknown>[]): string[] {
  const ids = new Set<string>();

  for (const fila of filas) {
    for (const valor of Object.values(fila)) {
      if (typeof valor === "string" && UUID.test(valor)) ids.add(valor);
      if (Array.isArray(valor)) {
        for (const item of valor) {
          if (typeof item === "string" && UUID.test(item)) ids.add(item);
        }
      }
    }
  }

  return [...ids];
}

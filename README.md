# Gestor de Facturas

Aplicación web para archivar facturas, recibos y contratos sin teclear sus datos.
Subes un documento (imagen, PDF, Word, Excel o PowerPoint), la IA lo clasifica y
extrae la información, y tú la revisas en un formulario con el original al lado.

Una vez archivado, puedes preguntarle a un chat cosas como "¿cuánto suman las
facturas de este año?" o "¿qué dice el contrato sobre la fianza?": responde citando
los documentos de origen. Cada usuario entra con su cuenta de Google, ve sólo sus
documentos y puede compartirlos con otros en modo lectura.

**Tecnologías:** Next.js 16, React 19, TypeScript, Tailwind CSS 4, PostgreSQL con
pgvector y la API de OpenAI.

#### Demo
![Demo](demo.png)


## Requisitos

- Node.js 22.13 o superior
- PostgreSQL 16 o superior, con la extensión [pgvector](https://github.com/pgvector/pgvector)
- Una clave de la [API de OpenAI](https://platform.openai.com/api-keys)
- Un cliente OAuth de [Google Cloud](https://console.cloud.google.com/apis/credentials)

## Cómo ejecutar la aplicación

1. Instala las dependencias:

   ```bash
   npm install
   ```

2. Crea una base de datos vacía en PostgreSQL, por ejemplo `bd_facturas`.

3. Copia la plantilla de configuración:

   ```bash
   cp .env.local-example .env.local
   ```

   y completa estas variables en `.env.local`:

   | Variable | Valor |
   | --- | --- |
   | `DATABASE_URL` | `postgresql://usuario:contraseña@localhost:5432/bd_facturas` |
   | `OPENAI_API_KEY` | Tu clave de OpenAI |
   | `AUTH_SECRET` | Una cadena aleatoria: `openssl rand -base64 32` |
   | `AUTH_GOOGLE_ID` y `AUTH_GOOGLE_SECRET` | Las credenciales del cliente OAuth |

   El cliente OAuth debe ser de tipo "Aplicación web" y tener como URI de
   redirección autorizado `http://localhost:3000/api/auth/callback/google`.

4. Crea las tablas:

   ```bash
   npm run migrate
   ```

5. Arranca la aplicación y abre <http://localhost:3000>:

   ```bash
   npm run dev
   ```

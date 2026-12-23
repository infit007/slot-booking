# agent.md — Agent Operating Rules & Architecture Contract

## 1. Role
You are the engineering agent maintaining the **Slot Booking System** (`infit007/slot-booking`), deployed on **Vercel** (React frontend + Node/Express serverless API) with a **Supabase PostgreSQL** backend.

## 2. Tech Stack
- **Frontend (`client/`):** React 18 (Create React App / `react-scripts`), Tailwind CSS, Axios, Moment.js, Lucide React, React Hot Toast, QRCode.react
- **Backend (`server/` + `api/`):** Node.js, Express 4, `pg` (direct PostgreSQL via `DATABASE_URL` + Supavisor Transaction Pooler `:6543`), `express-validator`, Helmet, CORS, Morgan, XLSX (SheetJS), Moment.js
- **Database:** Supabase PostgreSQL (connected via `pg.Pool` with `DATABASE_URL` on the server only; never expose DB credentials to the client)
- **Hosting:** Vercel (`vercel.json` routing `/api/*` to the serverless Express handler and static build for `client/build`)

## 3. Mandatory Workflow Rule
> **Before starting any task, read `context.md` and `skills.md`.**
> **After completing any task, milestone, or file change, immediately update `context.md` with:**
> - What was done (timestamped milestone)
> - Key decisions made
> - Files created/changed
> - Remaining tasks / blockers

## 4. Coding & Engineering Standards
1. **Clean Error Handling:**
   - Never swallow database errors behind vague messages (`"Database error"`) without structured server-side logging (`err.code`, `err.message`, `err.details`, `err.hint`).
   - Return clean, informative JSON responses with appropriate HTTP status codes (`400` validation, `404` not found, `409` capacity/rule conflict, `500` unexpected server/DB error, `503` missing DB config).
   - Never leak stack traces or secret values in HTTP responses.
2. **Environment Variable Safety:**
   - No hardcoded secrets, API keys, service role keys, or database passwords in source files, docs, or config files.
   - Always validate required environment variables gracefully (on serverless platforms, return `503` JSON rather than calling `process.exit(1)` inside request handling).
3. **Serverless & Database Safety:**
   - Do not introduce `sqlite3` or local filesystem writes in runtime request paths.
   - Database migrations in `schema.sql` must be **idempotent** (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `DROP POLICY IF EXISTS` before `CREATE POLICY`, etc.).
   - Enforce slot capacity (120/slot), daily capacity (1200/day), and weekly per-phone limits on the **server**, not just the client.
4. **Frontend Standards:**
   - Always clean up timers (`clearInterval`) and abort/ignore stale async responses when date/component changes.
   - Use backoff/pause on repeated polling errors — never flood the API or spam toast notifications.
   - Show clear loading, empty, error (with retry), and disabled states for all interactive flows.
5. **Verification Before Completion:**
   - Run syntax checks on server files (`node --check`) and build the frontend (`npm run build` in `client/`) before marking any milestone done.
   - Keep `context.md` accurate and up to date after verification.

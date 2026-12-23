# skills.md — Technical Playbooks & Stack Patterns

Reusable implementation patterns specific to `infit007/slot-booking` (React + Express on Vercel Serverless + Supabase PostgreSQL).

---

## 1. Supabase / PostgreSQL on Vercel

### Connection Handling (`pg.Pool` + Supabase Supavisor Transaction Pooler)
- Connect directly to PostgreSQL using `pg` and `process.env.DATABASE_URL` (must start with `postgres://` or `postgresql://`).
- **Port selection:**
  - **Runtime on Vercel serverless:** Use **Supabase → Connect → Transaction pooler (`port 6543`)** (IPv4-compatible, multiplexed for short-lived serverless functions).
  - **CLI migrations / local schema push:** Use Session pooler / Direct connection (`port 5432`) via `npx supabase link` / `npx supabase db push`.
- Use serverless-safe pool settings and **never** use named prepared statements (`name` property in query config) because Supavisor transaction mode does not support session-level prepared statements:
  ```js
  const { Pool, types } = require('pg');
  types.setTypeParser(1082, (val) => val); // keep DATE as 'YYYY-MM-DD'

  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 3,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    ssl: isLocalhost ? false : { rejectUnauthorized: false },
  });
  ```
- Handle missing/invalid `DATABASE_URL` by returning HTTP `503` JSON instead of calling `process.exit(1)` (which crashes Vercel serverless invocations).
- Keep `GET /api/health` running a real lightweight query (`SELECT COUNT(*)::int AS configs FROM public.slot_configs`) so keep-alive pings prevent Supabase free-tier pausing.

### Idempotent SQL Migrations (`server/sql/schema.sql`)
- Always make SQL safe to re-run in the Supabase SQL Editor:
  - `CREATE TABLE IF NOT EXISTS public.slot_configs (...)`
  - `CREATE TABLE IF NOT EXISTS public.bookings (...)`
  - `CREATE INDEX IF NOT EXISTS ... ON public.bookings (date, time_slot);`
  - `CREATE INDEX IF NOT EXISTS ... ON public.bookings (phone, date);`
  - `DROP POLICY IF EXISTS ...; CREATE POLICY ...;`
- Seed default slot configuration with `ON CONFLICT (...) DO UPDATE` or `ON CONFLICT DO NOTHING`.
- Keep `supabase/migrations/` in sync with `server/sql/schema.sql`.

### Applying Migrations via Supabase CLI
```bash
# 1. Authenticate with Supabase CLI
npx supabase login

# 2. Link this repo to the production Supabase project
npx supabase link --project-ref lsyvbsfnnpdjcbiikasn

# 3. Push migrations in supabase/migrations/ to the remote database
npx supabase db push
```
- Never commit database passwords or access tokens; let `npx supabase login` store auth tokens outside the repository.

### Atomic Slot / Capacity Checks
- Simple `COUNT` then `INSERT` in Node has a race window under concurrent requests.
- Use a PostgreSQL RPC function (`public.create_booking_atomic`) with `pg_advisory_xact_lock` scoped to the booking date (and/or phone) so concurrent requests cannot exceed:
  - Per-slot capacity (`120`)
  - Daily total capacity (`1200`)
  - Weekly per-phone limit (`1` booking per week)
- On the backend, call `supabase.rpc('create_booking_atomic', ...)` and fall back to explicit `COUNT` + `INSERT` only if the RPC function does not yet exist (`PGRST202` / `42883`).

### Row Level Security (RLS)
- Enable RLS on `public.bookings`, `public.slot_configs`, and `public.admin_users`.
- The backend connects solely via `DATABASE_URL` (`pg.Pool`), requiring **only `DATABASE_URL` and `SESSION_SECRET`** on the server (no `SUPABASE_URL`, `SUPABASE_ANON_KEY`, or `SUPABASE_SERVICE_KEY` needed).
- Allow read-only access on `public.slot_configs` if ever queried publicly; deny anonymous (`anon`) and `authenticated` direct reads/writes on `public.bookings` and `public.admin_users` to protect PII and admin allowlist data.

### Admin Authentication (`pg` + `crypt` + HMAC-SHA256)
- Authenticate admins directly in Postgres by joining `auth.users` with `public.admin_users` (`is_active = true`) and checking `u.encrypted_password = crypt($2, u.encrypted_password)` (fall back to `extensions.crypt` on `42883`).
- Issue an HMAC-SHA256 signed token with `SESSION_SECRET` (default 8h TTL) and protect `POST /api/admin/login` with `express-rate-limit` (5 attempts / 15 min per IP, HTTP `429`).
- Verify the HMAC token locally in `requireAdminAuth` and re-check `public.admin_users.is_active = true` via `pg.Pool` so deactivated admins lose access immediately.

### Structured Server-Side DB Error Logging
```js
const logDbError = (context, error) => {
  console.error(`[DB ERROR] ${context}:`, {
    message: error?.message,
    code: error?.code,
    details: error?.details,
    hint: error?.hint,
  });
};
```
- Map common PostgreSQL/PostgREST codes:
  - `42P01` / `PGRST205`: table does not exist (hint: run `server/sql/schema.sql` in Supabase SQL Editor)
  - `23505`: unique constraint violation -> `409 Conflict`
  - `23514` / `22P02`: check/syntax violation -> `400 Bad Request`

---

## 2. Vercel Serverless Express Routing

- Keep `server/index.js` exportable as a module (`module.exports = app;`).
- Only call `app.listen(PORT)` when running locally (`if (require.main === module)` or `!process.env.VERCEL`).
- Provide `api/index.js` that simply re-exports `require('../server/index')`.
- Configure `vercel.json` to:
  - Build the React app from `client/` (`buildCommand` / `outputDirectory` or `@vercel/static-build`)
  - Route `/api/(.*)` to `/api/index.js` (serverless Node function)
  - Route non-file requests to `/index.html` for React SPA support
- Never rely on `sqlite3`, local JSON files, or ephemeral disk writes in `/api/*` handlers.
- Allow CORS for:
  - Local dev (`http://localhost:3000`)
  - Configured `CORS_ORIGIN` / `FRONTEND_URL`
  - Same-origin requests (no `Origin` header)
  - Production Vercel URLs (`https://*.vercel.app` or explicit allowlist)

---

## 3. Frontend Data Fetching & State Patterns

### Safe 30-Second Polling with Cleanup & Error Backoff
- Never fire parallel uncoordinated `setInterval` timers without error handling.
- Track consecutive failure count in a `useRef`.
- On success: reset failure count to `0` and keep the 30-second poll interval.
- On error:
  - Increment failure count.
  - Use exponential backoff (e.g., `30s -> 60s -> 120s`) and pause automatic polling after `3` consecutive failures.
  - Show a single clear error state with a manual **Retry** button — do **not** spam `toast.error` on every failed background poll.
- Use `setTimeout` scheduling (chained after each request finishes) instead of overlapping `setInterval` calls, and clear the timeout on unmount or when `selectedDate` changes.
- Ignore stale responses if `selectedDate` changed while a request was in flight (using a request counter or `cancelled` flag).

### Form Validation & UX
- Normalize phone numbers before validation and submission (strip spaces/dashes, keep optional leading `+` and digits).
- Debounce `checkWeeklyStatus` (e.g., 400ms) while typing a phone number instead of firing an API request on every keystroke.
- Show disabled + loading states on the submit button (`isBooking`), date refresh button, and slot selection during loading.
- Use `react-hot-toast` for clear user-triggered feedback (booking created, validation error, booking failed, manual retry error).
- Refresh both slot counts and daily status immediately after a successful booking.

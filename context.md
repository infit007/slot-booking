# context.md — Living Project State & Progress Log

> Agents must read `context.md` and `skills.md` before starting any task, and update this file immediately after completing any milestone or file change.

---

## Current Status
- **GitHub Issue:** #1 — https://github.com/infit007/slot-booking/issues/1
- **Active Branch:** `fix/1-schema-api-and-polling` (`main` untouched)
- **Phase:** Backend migrated from `@supabase/supabase-js` to direct PostgreSQL (`pg.Pool` + `DATABASE_URL` for Supavisor Transaction Pooler `:6543`). Local build & verification complete with zero errors.
- **Root Cause Fixed:**
  1. Added idempotent `server/sql/schema.sql` and synced Supabase CLI migration `supabase/migrations/20261223234500_initial_schema.sql` to initialize `public.slot_configs`, `public.bookings`, indexes, RLS policies, and the atomic `public.create_booking_atomic` RPC function.
  2. Updated `vercel.json` to route `/api/*` requests to `server/index.js` (`@vercel/node`) while serving `client/build` (`@vercel/static-build`) and SPA fallback `/index.html`.
  3. Migrated `server/index.js` from `@supabase/supabase-js` to direct PostgreSQL (`pg.Pool` with `max: 3`, `idleTimeoutMillis: 10000`, `connectionTimeoutMillis: 10000`, SSL for non-localhost, no named prepared statements, `DATE` OID 1082 kept as `'YYYY-MM-DD'`), safe `DATABASE_URL` validation (returns `503` instead of `process.exit(1)`), real DB query on `GET /api/health`, structured DB error logging (`code`, `message`, `detail`, `hint`), atomic RPC booking creation with advisory-locked transaction fallback, and `/api/admin/config` endpoints.
  4. Updated `client/src/components/BookingInterface.js` and `client/src/config.js` to align time slots (10 fixed slots), replace overlapping 30s intervals with safe chained polling + error backoff/pause after 3 consecutive failures, remove hardcoded `985` fallback, debounce weekly phone checks, normalize phone input, and show clear error/retry states.
  5. Updated `render.yaml` to use `DATABASE_URL` (`sync: false`) with no hardcoded secret.

---

## Architecture & Database Schema

### Current Codebase Audit
- **Root:** `package.json`, `vercel.json`, `.vercelignore`, `render.yaml`, `README.md`, `DEPLOYMENT.md`, `QR_CODE_FEATURES.md`
- **Backend (`server/`):**
  - `server/index.js` (Express 4 + `@supabase/supabase-js`)
  - `server/package.json` (no `sqlite3`, already uses `@supabase/supabase-js`)
  - `server/migrate-db.js` (legacy `pg` script; `pg` is not installed)
  - No `server/sql/schema.sql` yet
  - No `api/index.js` Vercel serverless entrypoint yet
- **Frontend (`client/`):**
  - `client/src/App.js`
  - `client/src/config.js` (time slots mismatch: lists 18 slots vs backend's 10 fixed slots)
  - `client/src/services/api.js` (Axios client, `REACT_APP_API_URL || '/api'`)
  - `client/src/components/BookingInterface.js` (two uncoordinated 30s `setInterval` polls, hardcoded `985` fallback on error, toast spam on poll failures)
  - `client/src/components/CustomCalendar.js`
  - `client/src/components/AdminPanel.js` (contains hardcoded default admin credentials — flagged below)
  - `client/src/components/QRCodeModal.js`

### Planned Database Schema (`server/sql/schema.sql`)
- `public.slot_configs`: Configurable daily capacity (default `1200`), per-slot capacity (default `120`), and active time slots.
- `public.bookings`: `id`, `name`, `phone`, `purpose`, `location`, `date`, `time_slot`, `created_at` with constraints and indexes on `(date, time_slot)` and `(phone, date)`.
- `public.create_booking_atomic(...)`: PostgreSQL RPC function using advisory transaction locks to prevent overbooking and enforce weekly per-phone limits atomically.
- RLS enabled on both tables; `anon` has no direct access to `public.bookings`.

---

## Environment Variables Required

### Vercel (Serverless API & Build)
- `DATABASE_URL` — PostgreSQL connection string from **Supabase → Connect → Transaction pooler (port 6543)** (`postgresql://...`, IPv4-compatible for Vercel serverless)
- `NODE_ENV` — `production`
- `CORS_ORIGIN` *(optional)* — Comma-separated extra allowed origins
- `REACT_APP_API_URL` *(optional)* — Defaults to `/api` for same-origin Vercel deployment

### Local Development
- `server/.env`: `DATABASE_URL` (Supabase Transaction pooler `:6543` or local Postgres), `PORT=5000`, `NODE_ENV=development`
- `client/.env`: `REACT_APP_API_URL=http://localhost:5000/api` (or rely on CRA proxy if matching `PORT`)

---

## Completed Milestones (Timestamped Log)
- **2026-12-23T23:31+05:30 — Repository Audit & Phase 1 Workflow Files**
  - Inspected root configs (`package.json`, `vercel.json`, `render.yaml`, `README.md`, `DEPLOYMENT.md`), backend (`server/index.js`, `server/migrate-db.js`, `server/package.json`), and frontend (`client/src/*`).
  - Created `agent.md`, `skills.md`, and `context.md` in the project root.
- **2026-12-23T23:33+05:30 — Supabase Schema (`server/sql/schema.sql`)**
  - Created idempotent SQL migration with `public.slot_configs` (default 1200 daily / 120 per slot / 10 fixed time slots), `public.bookings` (with check constraints), indexes on `(date, time_slot)`, `(phone, date)`, and `(created_at DESC)`, RLS policies protecting PII, and `public.create_booking_atomic(...)` RPC using advisory transaction locks.
- **2026-12-23T23:34+05:30 — Backend API & Vercel Serverless Routing**
  - Refactored `server/index.js` to export `app` for Vercel serverless (`if (require.main === module) app.listen(...)`), validate `SUPABASE_URL` / `SUPABASE_SERVICE_KEY` safely (returning `503` instead of `process.exit(1)`), prevent `postgresql://` URIs from being passed to `createClient()`, log structured DB errors (`message`, `code`, `details`, `hint`), load dynamic slot config with safe fallback, normalize phone numbers, reject past dates, and call `create_booking_atomic` RPC with safe fallback.
  - Updated `vercel.json` to build both `client/package.json` (`@vercel/static-build`) and `server/index.js` (`@vercel/node`), routing `/api/(.*)` to `server/index.js` and falling back to `/index.html` for SPA routes.
- **2026-12-23T23:36+05:30 — Frontend Polling, Validation & Error Handling**
  - Aligned `client/src/config.js` with the 10 backend time slots and added `slotCapacity: 120` and `pollIntervalMs: 30000`.
  - Updated `client/src/components/BookingInterface.js` to use a single chained `setTimeout` polling loop with exponential backoff (`30s -> 60s -> 120s`) and pause after 3 consecutive failures, removed the hardcoded `985` fallback, eliminated toast spam on background polls, added inline error/retry UI, debounced weekly status checks (400ms), normalized phone numbers before validation/submission, and refreshed both daily status and slot grid immediately after booking.
- **2026-12-23T23:37+05:30 — Initial Static Checks**
  - `node --check server/index.js`, `vercel.json` JSON parse, and `client/src/config.js` ES module import passed.
- **2026-12-23T23:45+05:30 — Issue #1 Branch, Migration Setup, Secret Cleanup**
  - Verified active branch is `fix/1-schema-api-and-polling` (`main` untouched).
  - Verified `.gitignore` ignores `.env`, `.env.*.local`, `node_modules/`, `*/node_modules/`, `client/build/`, and `client/dist/`.
  - Created `supabase/migrations/20261223234500_initial_schema.sql` from `server/sql/schema.sql`.
  - Documented Supabase CLI commands (`npx supabase login`, `npx supabase link --project-ref lsyvbsfnnpdjcbiikasn`, `npx supabase db push`) in `skills.md`.
  - Removed hardcoded PostgreSQL URI from `render.yaml` and replaced with `sync: false` env placeholders (`SUPABASE_URL`, `SUPABASE_SERVICE_KEY`).
- **2026-12-23T23:48+05:30 — Full Local Install & Build Verification**
  - `npm run install-all` — passed (exit code `0`: root +30 packages, server 130 packages, client 1562 packages).
  - `npm run build` — passed (exit code `0`, `148.14 kB` gzipped JS / `7.7 kB` CSS; **0 errors**, **0 warnings** in modified files). Pre-existing ESLint warnings remain in `AdminPanel.js:46` (`showDeleteConfirm` unused) and `QRCodeModal.js:41` (`fetchSlotStatus` hook dependency).
  - `node -e "require('./server/index.js')"` — passed (exports Express app function cleanly without crashing when env vars are missing).
- **2026-12-23T23:59+05:30 — Migrated Backend to Direct PostgreSQL (`pg` + `DATABASE_URL`)**
  - Removed `@supabase/supabase-js` and installed `pg` in `server/package.json`.
  - Replaced all Supabase JS calls in `server/index.js` with parameterized `pool.query($1, ...)` queries using a module-level `pg.Pool` (`max: 3`, `idleTimeoutMillis: 10000`, `connectionTimeoutMillis: 10000`, SSL `{ rejectUnauthorized: false }` for non-localhost, no named prepared statements for Supavisor `:6543` compatibility).
  - Set `types.setTypeParser(1082, (val) => val)` so PostgreSQL `DATE` values always serialize as `'YYYY-MM-DD'`.
  - Updated `GET /api/health` to execute `SELECT COUNT(*)::int AS configs FROM public.slot_configs` (supports keep-alive pings to prevent Supabase free-tier pausing; returns `503` on error).
  - Updated `POST /api/bookings` to call `public.create_booking_atomic(...)` with explicit `BEGIN`/`COMMIT`/`ROLLBACK` + `pg_advisory_xact_lock` fallback if RPC function is missing (`42883`).
  - Added `GET /api/admin/config` and `PUT /api/admin/config` for reading/updating `public.slot_configs`.
  - Updated `render.yaml`, `agent.md`, and `skills.md` for `pg` + `DATABASE_URL` + Transaction Pooler `:6543` runtime vs `:5432` CLI migrations.
  - Verification passed: `node --check server/index.js`, `node -e "require('./server/index.js')"` (exports Express `app`, logs `[DB CONFIG ERROR]` safely without crashing), and `npm run build` (exit code `0`, `148.14 kB` gzipped JS / `7.7 kB` CSS, 0 errors).
- **2026-12-24T00:15+05:30 — Keep-Alive Workflow, Typo Fix & Gitignore Update**
  - Created `.github/workflows/keep-alive.yml` running every 6 hours (`0 */6 * * *`) plus `workflow_dispatch`, curling `https://slot-booking-lime.vercel.app/api/health` with `--fail` so Supabase stays active via `SELECT COUNT(*)::int AS configs FROM public.slot_configs`.
  - Fixed Supabase project-ref typo (`lsyvbsfnnppdjcbiikasn` → `lsyvbsfnnpdjcbiikasn`) in `skills.md` and `context.md`.
  - Added `supabase/.temp/` to `.gitignore`.

---

## Pending / Next Steps
1. **Push Supabase Migration (Production DB):**
   ```bash
   npx supabase login
   npx supabase link --project-ref lsyvbsfnnpdjcbiikasn
   npx supabase db push
   ```
   *(Alternative: paste `server/sql/schema.sql` into Supabase Dashboard → SQL Editor → Run.)*
2. **Configure Vercel Environment Variables:**
   - Set `DATABASE_URL` to the **Supabase → Connect → Transaction pooler (port 6543)** URI (`postgresql://...`) and `NODE_ENV=production` in **Vercel → Project Settings → Environment Variables**.
3. **Commit, Push & Deploy (`fix/1-schema-api-and-polling`):**
   - Review `git status` (note untracked `client/bun.lock` and `server/bun.lock` if not intended to commit).
   - Commit changes referencing `Fixes #1`, push branch, open PR into `main`, and verify Vercel preview deployment:
     - `GET /api/health` → `{"status":"OK","database":"Supabase PostgreSQL Connected",...}`
     - `GET /api/slots/status/overall?date=YYYY-MM-DD`
     - `GET /api/slots/YYYY-MM-DD`
     - Submit a test booking in the UI and verify immediate refresh.
4. **Security Follow-Up Plan (Separate PR / Issue):**
   - **Rotate old Render DB password:** Since the old URI was previously committed in `render.yaml`, rotate/revoke it in Render (or delete the unused DB) and consider purging git history if still active.
   - **Move Admin Auth Off the Client (`client/src/components/AdminPanel.js`):**
     1. Add `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH` (or `ADMIN_PASSWORD` initially), and `ADMIN_SESSION_SECRET` to server/Vercel env vars.
     2. Add `POST /api/admin/login` (verifies credentials server-side, returns signed HttpOnly cookie or short-lived JWT) and `POST /api/admin/logout`.
     3. Add `requireAdminAuth` middleware to all `/api/admin/*` routes (`bookings`, `DELETE`, `export`, `stats`).
     4. Remove `DEFAULT_USERNAME`, `DEFAULT_PASSWORD`, and `localStorage.getItem('adminAuthenticated')` from `AdminPanel.js`.
     5. Also clean up the 2 pre-existing ESLint warnings (`AdminPanel.js:46`, `QRCodeModal.js:41`).

---

## Known Issues & Fixes
- **Issue:** Live API returns `{"error": "Database error"}` on `overall?date=YYYY-MM-DD` and `/api/slots/:date`.
  - **Cause:** Supabase `public` schema has 0 tables (`bookings` table missing), plus `vercel.json` lacked `/api/*` serverless routing.
  - **Planned Fix:** Provide idempotent `server/sql/schema.sql`, add `api/index.js`, update `vercel.json`, and improve server-side DB error logging.
- **Issue:** `client/src/components/BookingInterface.js` spams failing requests and error toasts every 30s when backend fails, and shows a hardcoded fallback `985`.
  - **Planned Fix:** Replace overlapping intervals with chained `setTimeout` polling, exponential backoff/pause after consecutive failures, single error banner + Retry button.
- **Security Note:** `render.yaml` contains a hardcoded PostgreSQL connection string (legacy Render DB) and `client/src/components/AdminPanel.js` contains hardcoded default admin credentials. Recommend rotating credentials and moving admin auth server-side as a follow-up.

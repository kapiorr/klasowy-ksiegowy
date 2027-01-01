# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Klasowy Księgowy is a web app (PWA) for managing a school class's shared fund: collections, student payments, withdrawals. React 19 + Tailwind 4 + Vite frontend, Express 5 + PostgreSQL 18 backend, deployed with Docker Compose behind a Cloudflare Tunnel. Plain JavaScript ESM throughout, no TypeScript, no ORM.

Identifiers, DB columns, API paths, comments, UI text and commit messages are in Polish. Commits use conventional prefixes, e.g. `feat(security): ...`, `fix(docker): ...`. Core vocabulary: `składka` = collection, `wpłata` = payment in, `wypłata` = withdrawal, `uczeń` = student, `użytkownik` = user account, `zaległości` = arrears, `blokada` = login/IP block.

## Commands

```bash
cp .env.example .env                    # then fill in; required vars listed below
docker-compose up -d --build            # build and run everything → http://localhost:5173
docker-compose up -d --build backend    # rebuild one service after a change (source is copied into the image, not mounted)
docker logs -f ksiegowy_backend
docker exec -it ksiegowy_db sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"'

cd frontend && npm run build            # frontend build check
cd backend && npm run dev               # node --watch; needs the env vars and a reachable Postgres
```

```bash
npm run lint                            # ESLint, in backend/ or frontend/
cd backend && npm test                  # node:test against in-memory Postgres (PGlite); no Docker needed
cd backend && node --import ./test/setup.js --test-name-pattern='CSV' test/api.test.js   # selected tests
```

Tests (`backend/test/api.test.js`) start the real app with `src/db.js` swapped for PGlite loaded from `init.sql`. They share one database and run in order; the backup restore tests must stay last. The `pg_stat_statements` migration error in their output is expected. The frontend has no tests.

CI (`.github/workflows/security.yml`) runs gitleaks, `npm audit --audit-level=high`, lint, tests, the frontend build and CodeQL.

The backend exits at startup without `JWT_SECRET`, `DATABASE_URL` (composed by docker-compose), `PEPPER`, `MFA_ENCRYPTION_KEY` and `APP_URL`. Only the frontend's port is published, and the Vite dev proxy targets `http://backend:3001`, a Docker hostname, so `npm run dev` in `frontend/` on the host cannot reach the API without changing that.

## Architecture

Browser → nginx/OpenResty (`frontend/nginx.conf`: static files, CSP, real client IP, scanner traps) → `/api/*` → Express → Postgres. The database is on an internal network that only the backend can reach.

### Backend (`backend/src`)

`index.js` holds app setup, middleware order, router mounting, migrations, admin seeding and scheduler start. The order matters: global rate limit (200 requests / 15 min per IP) → IP block check against `blokady` → `activityMiddleware` → `suspiciousTracker` → routes. Routes contain their SQL directly (`db.query` with parameters); there is no service layer.

**Schema changes go in two places**: `init.sql` (runs only on an empty volume) and the `migrations` array in `index.js` (runs on every start, so each statement must be idempotent). A failing migration is only logged as `Migracja blad:` and startup continues, so check the logs. The `wplaty_summary` view (per-student paid/remaining) is also defined in both.

**Backups list columns explicitly.** A new column or table must be added to export in `scheduler.js` (`generateBackup`, automatic) and `routes/backup.js` (manual), plus restore in `routes/backup.js`, or it is silently lost on restore. Single-collection backup/restore is separate code in `routes/backup.js`.

**Auth** (`middleware/auth.js`): roles are `admin`, `ksiegowy`, `podglad_pelny`, `podglad`, guarded by `requireAuth`, `requireAdmin`, `requireKsiegowy` (admin + ksiegowy) and `requireKsiegowyOrPelny`. `podglad` must be linked to a student (`uczen_id`). The JWT is accepted from the httpOnly cookie or a Bearer header, but `requireAuth` takes role and `uczen_id` from the database, not the token. `sessions_invalidated_at` revokes older tokens and `uniewaznione_tokeny` holds the `jti` of logged-out ones. Tokens with a `purpose` claim (step-up, forced password change) are never sessions. Accounts with forced but unconfigured MFA get 403 `{ mfa_setup_required: true }`.

**Session and login**: the session lives only in the httpOnly cookie (`secure` when `APP_URL` is https); the frontend keeps just the `user` display data in localStorage and never sends an `Authorization` header (the API still accepts Bearer for API clients and tests). Login thresholds are in `logger.js`: 3 failures for a login or IP require a CAPTCHA (428 `captcha_required`), 5 block the login|IP pair and the IP, 20 failures from many IPs block the login. Reset-password links carry the token in the URL fragment (`/reset-hasla#token=...`). Fonts are self-hosted (`@fontsource/*`), so the CSP has no Google hosts.

**Step-up**: destructive or sensitive routes add `requireStepUp` after the role guard. It returns 403 `{ step_up_required: true }`; the frontend then shows `StepUpModal` and retries the request.

**Personal data**: user email and phone exist only as `email_enc` / `telefon_enc` (AES-256-GCM) with `email_hmac` for lookup and uniqueness. Use `encryptField` / `decryptField` / `hmacField` from `fieldCrypto.js`. Without `DATA_ENCRYPTION_KEY` values are stored with a `plain:` prefix; `migrujDaneKontaktowe` in `index.js` encrypts them at the first start with a key. Never return the `*_enc` / `email_hmac` columns from the API (`decryptUser` strips them). Backups contain the decrypted values.

**Never change `PEPPER`, `MFA_ENCRYPTION_KEY` or `DATA_ENCRYPTION_KEY` on an existing installation**: passwords, MFA secrets or contact data become unusable.

**TOTP**: use `verifyTotpCode` from `crypto.js`. otplib 13's `verify()` is async, and treating its Promise as a boolean previously bypassed MFA.

**Audit log**: mutating routes call `log({ uzytkownik_id, ip: getIP(req), akcja, zasob, szczegoly })`, with old → new values for edits. New `akcja` values need a label in `frontend/src/pages/Logi.jsx`. Backup and CSV import actions are logged by `activityMiddleware` through `AKCJE_MAP` in `logger.js` instead.

**Admin alert types** (`sendAdminAlert(..., typ)`) are columns of `admin_powiadomienia`. A new type touches: the schema and migration, `DOMYSLNE` in `routes/powiadomienia.js`, `TYPY_LABELS` in `mailer.js`, both backup exports and restore, and `Ustawienia.jsx`.

**Automatic IP blocking** (`suspicious.js`): honeypot paths in `index.js` and nginx block an IP for 24 h, and a burst of 404/401/403 responses for 1 h. Don't add real endpoints that match `HONEYPOT_PATHS` (e.g. `/api/users`, `/api/admin`, `/api/export`, `/api/auth/register`) or SPA routes that match the trap regex in `nginx.conf` (e.g. `/admin`, `/console`). Honeypot responses (and repeat hits from already blocked IPs) are delayed by `HONEYPOT_TARPIT_MS` (default 5000, 0 = off; max 100 held at once). Private IPs and `TRUSTED_IPS` are exempt.

Expected 403s (step-up, MFA setup) set `res.locals.oczekiwanaOdmowa` so they don't count toward the burst.

The JSON body limit is 100 KB (`bodyParsers.js`). Larger limits are per route and parsed only after the auth guards: withdrawals with attachments `POST/PUT /wyplaty` (15 MB) and the CSV imports (1 MB), both listed in `DUZE` in `bodyParsers.js`, plus the restore routes in `RESTORE_PATHS` (`routes/backup.js`, 100 MB). nginx allows 16 MB by default and 100 MB only in the restore `location` (`frontend/nginx.conf`); the proxy settings shared by `/api/` locations are in `frontend/proxy-api.conf`.

**CSV**: use `csvRow` / `parseCsvLine` from `csv.js` (quoting plus neutralisation of formula characters). Exports of personal data, logs and CSV require step-up and are audit-logged.

Withdrawal attachments are stored in Postgres as BYTEA and checked by magic bytes (`filecheck.js`).

### Frontend (`frontend/src`)

- All API calls live in `api.js`. `request()` adds the token, redirects on 401 or a blocked IP, and handles step-up. File downloads use raw `fetch`; use `fetchWithStepUp` when the route requires step-up.
- `Protected` in `App.jsx` guards routes by role; the backend guards are the real enforcement, so keep the two in line.
- Use `useDialog` (`components/Dialog.jsx`) for confirmations and messages.
- The Tailwind 4 theme (`ink`, `paper`, `sage-*`, fonts) is in the `@theme` block of `index.css`. Dark mode uses the `.dark` class, so new UI needs `dark:` variants.
- The CSP in `nginx.conf` allows only same-origin scripts and connections; any external resource needs a change there.

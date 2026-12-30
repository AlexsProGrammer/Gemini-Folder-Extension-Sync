# Gemini Sync Backend

A self-hosted, **zero-knowledge** sync backend for the Gemini Folders with Backend Sync extension. It stores nothing but opaque, client-side-encrypted blobs — one per Google account — so the server operator (even you) cannot read your projects, notes, prompts, or chats.

## Install

The backend is meant to run on a machine that is **online 24/7 and reachable from all your devices** — a VPS, or an always-on home server with a **public IP or a domain** (with Nginx/Caddy providing TLS in front, see below). It binds to loopback only; never expose the raw port to the internet.

### 1. Requirements

- Docker + Docker Compose (or Node.js 22+ for a non-Docker run)
- A domain with DNS pointing at the machine (recommended) — e.g. `sync.example.com`

### 2. Configure API keys (`.env`)

```bash
cd backend
cp .env.example .env
chmod 600 .env        # it holds your keys
```

Generate one secret per person with:

```bash
openssl rand -base64 32
```

Paste each generated string into `.env` as a named key (see [The `.env` File & API Keys](#the-env-file--api-keys) below for the full variable layout). All keys in the example are commented out: define at least `API_KEY_YOURNAME` + `API_KEY_YOURNAME_ACCOUNTS`. Placeholder values (containing `replace_with`, `changeme` or `example`) stop the start. Use at least 32 characters; shorter keys log a warning, and fewer than 16 stop the start.

### 3. Create the data directory

```bash
mkdir -p data
sudo chown -R 1000:1000 ./data
```

The container runs as user `node` (uid/gid **1000**) and `./data` is a bind mount. If the directory is not writable by uid 1000, SQLite fails on boot with `unable to open database file` (`SQLITE_CANTOPEN`).

### 4. Start the container

```bash
docker compose up --build -d
docker compose logs -f        # verify startup, then Ctrl+C
```

With the shipped `.env.example` the service listens on **`127.0.0.1:3350`** (change `PORT` in `.env` if you like — keep the Nginx upstream in sync). Only loopback is exposed, so the backend is unreachable from the outside until you put a reverse proxy in front of it.

### 5. Nginx TLS reverse proxy (for remote access)

The repo ships a production-ready config: [`nginx/gemini-folder-sync.config`](nginx/gemini-folder-sync.config) — HTTP→HTTPS redirect, TLS 1.2/1.3 with Mozilla intermediate settings, HSTS, an edge API-key header gate, a strict route table (`GET|POST /api/v1/sync/<64 hex>` and `GET …/history[/<id>]` only), per-IP rate limiting, and privacy-safe access logs (no client IPs, no query strings, never logs the `Authorization` header).

Install it (Debian/Ubuntu):

```bash
sudo cp nginx/gemini-folder-sync.config /etc/nginx/sites-available/gemini-folder-sync.conf
sudo ln -s /etc/nginx/sites-available/gemini-folder-sync.conf /etc/nginx/sites-enabled/
sudo nano /etc/nginx/sites-available/gemini-folder-sync.conf   # replace every sync.example.com with your domain
```

Obtain a certificate and reload:

```bash
sudo mkdir -p /var/www/certbot
sudo certbot certonly --webroot -w /var/www/certbot -d sync.example.com
sudo nginx -t && sudo systemctl reload nginx
```

Notes:

- The config is written for nginx's `http {}` context (it uses `map`, `limit_req_zone`, `upstream`) — that is why it lives in `sites-available` as a plain include, and why the file suffix must be `.conf` when placed in `conf.d`-style setups.
- No secrets are needed in the nginx file. The backend validates API keys from `backend/.env` itself; nginx only checks that a `Bearer` header is present (defense in depth) and enforces the route allowlist.
- The upstream is hard-coded to `127.0.0.1:3350` — the default with the shipped `.env.example`. If you change `PORT` in `.env`, change it here too.
- Enable HSTS only after HTTPS is confirmed working (it pins browsers to HTTPS for two years).
- For Caddy users the equivalent is a two-line Caddyfile entry proxying to `127.0.0.1:3350` — Caddy handles certificates automatically.

Your sync URL is now `https://sync.example.com`. Enter it plus your personal API key in the extension's Sync Settings (panel header → sync badge).

## The `.env` File & API Keys

The backend reads its entire configuration from `backend/.env`, which is passed into the container via `env_file` in [`docker-compose.yml`](docker-compose.yml). Variables:

```env
PORT=3350                     # listen port (must match the reverse-proxy upstream)
DB_PATH=/app/data/sync.db     # SQLite file inside the container (bind-mounted ./data)
LOG_LEVEL=info                # Fastify log level
HISTORY_MAX_MB=100            # space for earlier versions, per account
BACKUP_DIR=/app/data/backups  # default: "backups" next to the database
BACKUP_INTERVAL_HOURS=24      # how often the database is copied
BACKUP_KEEP=7                 # how many copies stay
TRUST_PROXY=loopback,uniquelocal # proxy IPs/CIDRs or false (default covers loopback + Docker bridge); "true" is unsafe
# CORS_ORIGINS=               # optional comma-separated allowlist (disabled by default)

API_KEY=<secret>              # legacy single key; allowed on ALL accounts

API_KEY_ALICE=<secret>        # per-person bearer token
API_KEY_ALICE_ACCOUNTS=0000…0 # which account hashes this key may access
API_KEY_BOB=<secret>
API_KEY_BOB_ACCOUNTS=*        # * = all accounts (server owner)
```

How the key registry works — the backend scans the environment for `API_KEY_*` variables at startup:

- `API_KEY_<NAME>=<secret>` — the bearer token this person enters in the extension. The `<NAME>` label is for your own bookkeeping/audit only; it is never sent by clients.
- `API_KEY_<NAME>_ACCOUNTS` — which `accountId` hash(es) the key may access: `*` for all accounts (server owner), or a comma-separated list of 64-char hex account hashes (shown in the extension's sync settings modal). Every named key **must** have this variable, otherwise startup fails (fail-closed).
- Keys are compared in **constant time** via SHA-256 digest lookup (see `src/common/guards/api-key.registry.ts`).
- The key is checked before the request body is read. More than 20 failed logins from one IP in 10 minutes get `429` with `Retry-After`; a valid key from that IP still works. Failed logins and successful pushes are logged (pushes with the key name, never the key).
- Requests are limited to 120 per minute per key and route; the nginx sample also limits per IP.
- The legacy `API_KEY` remains valid and is allowed on all accounts; remove it once everyone has a named key.
- Account hashes are client-generated SHA-256 digests — each Google account gets its own blob, and a person's key can only touch the blobs it is bound to.

Generate all secrets with `openssl rand -base64 32`. Rotating or revoking a key is an edit to `.env` plus `docker compose restart` — no database changes, and nginx never needs touching.

## How It Works

- The extension compresses and encrypts the entire workspace (projects, subfolders, system prompts, notes, prompt library) locally with **AES-GCM-256**, using a key derived from your passphrase via **PBKDF2 (600,000 iterations, SHA-256, random salt stored inside the ciphertext)**.
- Only `{ ciphertext, iv, version, updatedAt, baseVersion? }` ever leaves your browser.
- The backend stores these blobs in **SQLite (WAL mode, `synchronous = NORMAL`)** and enforces **optimistic concurrency** inside `IMMEDIATE` transactions: pushes with a stale `version` or mismatched `baseVersion` are rejected with `409 Conflict` plus the server's current state, letting the client resolve conflicts (newest / merge / keep local / keep remote).
- Conditional `GET` via `ETag` / `If-None-Match` returns `304 Not Modified` when the remote blob has not changed.
- All sync requests authenticate with a `Bearer` API key compared via SHA-256 digest lookup. Multiple per-person keys are supported, each bound to a fixed set of account hashes (or all accounts).

## Privacy / GDPR

- **Account IDs**: the client sends a SHA-256 hash of the account email. Raw emails are never sent or stored on the server. The hash is pseudonymous, not anonymous: someone who knows an email address can recognize its hash in logs or in `API_KEY_*_ACCOUNTS`.
- **No plaintext**: the server never decrypts, parses, or logs payloads.
- **Log hygiene**: `Authorization` headers and client IPs are redacted from Fastify logs; the shipped nginx config applies the same policy at the edge.
- **Data sovereignty**: everything lives in a single SQLite file you host.

## API

Base URL: `http://127.0.0.1:3350` locally (your HTTPS domain behind the reverse proxy in production). All `/api/v1/sync/*` routes require `Authorization: Bearer <API_KEY>`.

| Method | Path | Description |
| ------ | ---- | ----------- |
| `GET` | `/health` | Unauthenticated loopback health check (`{ status: 'ok' }`, `503` if the database cannot be read). Blocked externally by nginx's `location / { return 404; }`. |
| `GET` | `/api/v1/sync/:accountId` | Fetch the encrypted blob. Returns `ETag` and `304 Not Modified` when `If-None-Match` matches; `404` if the account has never pushed. |
| `POST` | `/api/v1/sync/:accountId` | Push `{ version, ciphertext, iv, updatedAt, baseVersion? }` inside a SQLite `IMMEDIATE` transaction. Returns `201`/`200` on success, `409` with `serverState` on stale `version`, or a missing or mismatched `baseVersion` once data exists (an identical repeat is accepted). `400` if `version` is more than 1,000,000 above the stored one or above 1,000,000,000, or `updatedAt` is more than one day ahead. |
| `GET` | `/api/v1/sync/:accountId/history` | Earlier versions, newest first: `[{ id, version, updatedAt, replacedAt, size }]`. |
| `GET` | `/api/v1/sync/:accountId/history/:id` | One earlier version with its `ciphertext` and `iv`; `404` if the account has no such version. |

`accountId` must be a 64-character lowercase hex string (the client's SHA-256 account hash). `iv` (max 64 chars) and `ciphertext` (max 10,000,000 chars) must be valid Base64. Keys bound to a subset of accounts get `403` on accounts outside their binding.

## Run Locally (Node 22+)

```bash
npm install
npm run build
API_KEY=my_secret npm start          # or: node dist/main.js
```

Development with hot reload:

```bash
npm run start:dev
```

`npm run check` runs the type check, the tests and an audit of the runtime packages.

`npm audit` (all packages) still reports 4 moderate findings. All are one old `esbuild` inside `drizzle-kit` (through `@esbuild-kit`), for which the current `drizzle-kit` release has no fix. The problem is in esbuild's development web server, which `drizzle-kit` does not start. `drizzle-kit` is a development tool and is not in the Docker image's runtime packages.

## Unblocking an Account

If a bad push left an account with a version number that devices cannot get past:

```bash
docker compose exec gemini-sync-backend npm run account:reset-version -- <accountId>
```

The stored row is saved to `data/reset-….json` and then removed; the history stays. Sync next from the device that has the correct data; it uploads its copy. Delete the JSON file once you no longer need it.

## Database Migrations

Schema is managed with Drizzle Kit:

```bash
npm run db:generate    # generate migration SQL into ./drizzle
npm run db:migrate     # apply migrations
```

The server applies them on every start and does not start if the `drizzle` folder is missing.

## History

Every push keeps the version it replaces. Per account these stay:

- the last 10 versions
- the newest version of each hour for 24 hours
- the newest version of each day for 30 days

up to `HISTORY_MAX_MB` (default 100), but always at least 3. Cleanup happens on a push, for that account only.

**Restore from the extension** (sync settings → *Restore an earlier version*). Putting old data back on the server alone does not work: devices compare the version number inside the encrypted data, see the old data as older and overwrite it.

The history is encrypted like the current data. **Changing the passphrase does not re-encrypt it:** earlier versions open with the earlier passphrase until they age out. If a passphrase was exposed, delete them: `docker compose stop`, then `sqlite3 data/sync.db "DELETE FROM sync_blob_history"` (and remove old backup files).

## Backups

The server writes a copy of the database to `data/backups/sync-<time>.db` every 24 hours while it runs (the first one a minute after the start, if due) and keeps the newest 7. They contain all accounts and their history, still encrypted.

**These files are on the same disk as the database. Copy them to another machine**, for example with a nightly job there:

```bash
rsync -a server:/path/to/backend/data/backups/ ./gemini-sync-backups/
```

To restore one after losing or damaging the database:

```bash
docker compose stop
rm -f data/sync.db data/sync.db-wal data/sync.db-shm
cp data/backups/sync-<time>.db data/sync.db
sudo chown 1000:1000 data/sync.db
docker compose start
```

A device that synced after that backup uploads its own, newer copy again. To go back to an earlier state on purpose, use the history instead.

## Container

`docker-compose.yml` runs the server with `init` (so `docker compose stop` is quick), a health check, a read-only file system apart from `./data` and `/tmp`, no Linux capabilities, `no-new-privileges`, 512 MB of memory and rotated logs. The base image is pinned by digest in the `Dockerfile`; to take over security updates, look up the new digest with `docker buildx imagetools inspect node:22-alpine` and replace both `FROM` lines.

## Tests

```bash
npx vitest run
```

Covers: placeholder keys, the login check before the body, the failed login limit, version limits, per-key rate limits, the account reset, 401 without/with bad API key, 404 on unknown account, successful push + round-trip GET, 409 conflict on stale version, plus per-key account authorization (403 on unbound accounts, wildcard key access), the API key registry, the history and its retention rules, backups and the database upgrade.

## Project Layout

```text
backend/
├── Dockerfile                  # Multi-stage build (node:22-alpine), runs as uid 1000
├── docker-compose.yml          # Loopback-bound deployment, passes the whole .env through
├── .env.example
├── drizzle/                    # Generated migrations
├── data/                       # Persistent SQLite WAL volume (chown 1000:1000)
├── nginx/gemini-folder-sync.config   # Production reverse proxy (TLS, edge key gate, rate limits)
└── src/
    ├── main.ts                 # Fastify bootstrap (10 MB body limit, trustProxy, helmet, CORS)
    ├── app.module.ts
    ├── health.controller.ts    # Loopback GET /health check
    ├── common/guards/api-key.guard.ts            # Bearer validation
    ├── common/guards/api-key.registry.ts         # API_KEY_* env scan + per-key account bindings
    ├── database/               # Drizzle + better-sqlite3 (WAL, synchronous=NORMAL, busy_timeout 5000), daily backup
    └── sync/                   # Controller (ETag/304), service (IMMEDIATE tx), DTOs, e2e specs
```

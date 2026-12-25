# yeo-cy-test

A thin full-stack slice that proves out **[Cyrius](https://github.com/MacCracken/cyrius)**
as the target language for the eventual SecureYeoman port: a Cyrius backend
server with SQL persistence and a TS/TSX frontend, exercising the basic
functionality SecureYeoman relies on.

Purpose: de-risk "rewrite SecureYeoman in Cyrius" by building the smallest
end-to-end thing that touches every layer of the future stack, and recording
where Cyrius needs work. **All findings are in [FINDINGS.md](FINDINGS.md).**

## What it is

- **Backend** — a Cyrius HTTP/1.1 server on `127.0.0.1:8080` (plaintext) **and `127.0.0.1:8443`
  (HTTPS, TLS 1.3 and 1.2)**, both serving the same routes off one
  [sandhi](https://github.com/MacCracken/sandhi) router, four workers each. Only sandhi's
  `server` bundle is linked, not the full library.
  Routes that are sy-core's own, with its paths, role checks and response shapes:
  - `POST /api/v1/auth/login`, `/refresh`, `/logout`, `/verify`; `GET /api/v1/auth/me`
  - `GET  /api/v1/audit` (also `/entries`), `/api/v1/audit/entries/:id`, `/stats`, `/chain/status`
  - `POST /api/v1/audit/verify`, `/retention`, `/repair` (which refuses, as sy-core does)
  - `GET  /api/v1/sandbox/capabilities`, `/health`
  - `POST /api/v1/security/dlp/classify`, `/scan`

  And the probe's own:
  - `GET  /`, `/app.js`     → the frontend
  - `GET  /api/health`      → `{ "status": "ok", … }`
  - `GET  /api/audit`       → public summary of the audit chain, its head signed with the server's Ed25519 key
  - `GET  /api/pubkey`      → that key's public half
  - `GET  /api/hwinfo`      → hardware-accelerator summary
  - `GET  /api/tee`         → key-sealing status
  - `GET  /api/admin`       → a route sy-core's role table does not know, so admin only
  - `GET  /api/notes`, `/api/notes/:id` → **public**
  - `POST /api/notes`, `PUT /api/notes/:id` → any session that may write memories
  - `DELETE /api/notes/:id` → admin
- **Storage** — [patra](https://github.com/MacCracken/patra), the sovereign Cyrius SQL database: notes, the audit chain
  and revoked tokens, in `yeo.patra`.
- **sy-core modules** — `crypto`, `audit`, `sandbox`, `privacy` and `types` are ported, and tested against values that this code did not produce.
  `auth` is ported in part (tokens, roles, sign-in and sign-out). `hwprobe` and `tee` are thin stand-ins. What each one
  has and lacks is in [`docs/development/state.md`](docs/development/state.md).
- **Frontend** — `web/app.tsx` is the typed source of truth: a notes dashboard
  (Home status, list+add, and a `#/notes/:id` detail/edit view) that drives the
  full CRUD API from the browser. `web/app.js` is **generated** from it by
  `cyrius build --target=js` (the cyrius 6.1.11+ TS/TSX→JS + JSX emitter); do not
  hand-edit `app.js`. JSX lowers to an `h()` runtime that renders user content as
  text nodes (XSS-safe).

Note bodies are stored in a patra `TEXT` column through a bound `?` parameter, so apostrophes, quotes and unicode
round-trip with no SQL injection. sandhi's limit applies: 64 KiB for a whole request, headers included.

## Build & run

```sh
./build.sh                 # mint TLS cert (if absent), emit web/app.js, build backend
./build/yeo-cy-test        # start the server (HTTP :8080 + HTTPS :8443)
# open http://localhost:8080/   (or  https://localhost:8443/  — self-signed cert)
```

The HTTPS listener needs `cert.pem` and `key.pem`; `build.sh` runs `./gen-certs.sh` if they are missing. It makes a
self-signed P-256 pair. P-384 and Ed25519 keys work too, but Chromium and Firefox take no Ed25519 certificate.

Everything has a default, so none of these is needed to try it. Secrets take 32 bytes or more; `openssl rand -hex 32`
makes one.

| variable | |
|---|---|
| `SY_SEAL_KEY` | encrypts `yeo-auth.key` and `yeo-identity.key`. Without it a key published in the source does, and the server says so. |
| `SECUREYEOMAN_JWT_SECRET` | signs the tokens, in place of the generated secret in `yeo-auth.key` |
| `SECUREYEOMAN_JWT_SECRET_PREVIOUS` | the one before it, while its tokens should still work |
| `SECUREYEOMAN_SIGNING_KEY` | signs the audit chain. Without it the key is derived from the token secret, and changing that secret makes the chain read as broken. |
| `SY_LOGIN_BURST`, `SY_LOGIN_REFILL_MS` | sign-ins and token refreshes allowed per address (this machine counts as one): 5, then one every 12,000 ms |

The two key files open only under the `SY_SEAL_KEY` they were made with, or none if there was none; with any other the
server refuses to start and leaves them alone. To set or change it, stop the server and delete both files. The server then
gets a new identity. If it generated the token secret itself (no `SECUREYEOMAN_JWT_SECRET`), that also ends all sessions
and, unless `SECUREYEOMAN_SIGNING_KEY` is set, makes the audit chain written so far read as broken.

Or step by step:

```sh
cyrius deps                                     # resolve patra + sakshi + stdlib
cyrius build --target=js web/app.tsx web/app.js # emit the frontend bundle
cyrius build src/main.cyr build/yeo-cy-test     # build the backend
```

```sh
# API smoke test
curl -s localhost:8080/api/health
curl -s localhost:8080/api/notes                                    # reads are public
# writes are RBAC-gated — sign in for a JWT, then send it as a Bearer token:
TOKEN=$(curl -s -X POST localhost:8080/api/v1/auth/login -H 'Content-Type: application/json' -d '{"password":"changeme"}' | grep -o '"accessToken":"[^"]*"' | cut -d'"' -f4)
curl -s -X POST localhost:8080/api/notes -H "Authorization: Bearer $TOKEN" -d '{"body":"hello cyrius"}'
```

## Test

```sh
tests/run.sh        # build, unit checks, module tests, backend e2e, UI e2e
```

`tests/verify.py` (backend, HTTP and HTTPS) and `tests/ui_check.mjs` (drives the emitted frontend against the backend)
each start and stop their own server on :8080 and :8443, and refuse to run when something else holds those ports.
Expected values that come from running sy-core's own code are in `tests/oracle/`, with the scripts that regenerate them.

## Layout

```
src/              — the backend; one file per module, listed in docs/development/state.md
web/app.tsx       — typed frontend, single source of truth
web/app.js        — served browser bundle (generated from app.tsx by cyrius)
web/index.html    — page shell
tests/*.tcyr      — module tests
tests/oracle/     — expected values from the original, and the scripts that regenerate them
tests/verify.py   — backend e2e
tests/ui_check.mjs — full-stack UI e2e
build.sh          — TLS cert (if absent), frontend emit, backend build
FINDINGS.md       — what fell short in Cyrius and its libraries (the real deliverable)
```

## Status

Backend, storage and frontend build all work on **cyrius 6.7.24** with patra 1.17.3, sandhi 1.14.10, ai-hwaccel 2.6.0 and
libro 2.15.0, checked 2026-12-25.

**It is still a probe.** It serves 17 of sy-core's 1,026 routes. The large pieces ahead are a PostgreSQL-sized schema on
patra or on a finished PostgreSQL client, `brain`, and most of `auth`. The measurements, the module table and the AGNOS
libraries that are usable today are in [`docs/development/state.md`](docs/development/state.md).

## License

AGPL-3.0-only (matches the parent SecureYeoman repository).

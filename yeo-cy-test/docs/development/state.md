# yeo-cy-test — Current State

> Refreshed every release. CLAUDE.md is preferences/process/procedures
> (durable); this file is **state** (volatile). What happened when is in
> [`CHANGELOG.md`](../../CHANGELOG.md); what fell short upstream is in
> [`FINDINGS.md`](../../FINDINGS.md).

## Version

**0.1.0**, verified 2026-12-25 on:

| | pin |
|---|---|
| cyrius | **6.7.24** (folds sigil 3.14.9, bayan, sakshi 2.7.1) |
| sandhi | **1.14.10** (`dist/sandhi-server.cyr`) |
| patra | **1.17.3** |
| ai-hwaccel | **2.6.0** |
| libro | **2.15.0** (linked, used only by `src/test.cyr`) |

The project stays on 6.7.24 by the owner's decision, until more of the 6.8 line is done. Each library is at its newest
release that is itself built on 6.7. For patra, newer ones exist: 1.17.4 to 1.17.7 are built on 6.8. Of what they fix,
one thing matters here: a crafted `yeo.patra` can make 1.17.3 take gigabytes of memory (FINDINGS).

HTTP on 127.0.0.1:8080 and HTTPS (TLS 1.3 and 1.2) on 127.0.0.1:8443 share one sandhi route table, four workers each, on
one patra database. Two faults of the TypeScript emitter are worked around: `web/app.tsx` avoids `.finally()`, and writes
some texts as `{" to edit"}` (FINDINGS, 2026-12-25).

## Where the port stands (measured 2026-12-25 against sy-core at HEAD)

> This is a probe with real modules in it, not a port that is nearly done.

| | |
|---|---|
| sy-core | **66,519** lines of Rust in 239 files |
| Probe | **6,033** lines of Cyrius in `src/`, **3,390** lines of `.tcyr` tests |
| sy-core routes (method + path, tests excluded) | **1,026** |
| Of those, served here | **17** (1.7%); the probe's other 13 are its own |
| TypeScript under `packages/` | 747,778 lines |

Module by module. "Ported" means tested against values this code did not produce: answers from running sy-core's own
code, or published test vectors and OpenSSL for `crypto` and the tokens.

| sy-core module | here | what is missing |
|---|---|---|
| `crypto` | **ported**: all 13 public functions | nothing |
| `audit` | **ported**: entry format 1.0.0, verification, retention, 8 of 10 routes | the two export routes |
| `auth` | **part**: tokens, the RBAC tables and checks, revocation, 5 of 53 routes | users, API keys, custom roles, OAuth, SSO, WebAuthn, break-glass |
| `sandbox` | **ported**: capability detection, the syscall lists, 2 of 13 routes | the routes that need the scan and policy stores |
| `privacy` | **ported**: the classifier and the masking of secrets; the 2 DLP routes that need only those | custom patterns, which only sy-core's own tests add |
| `types` | **ported**: every type, and reading the configuration file and environment. The server does not use it yet | nothing |
| `hwprobe` | **thin**: ai-hwaccel's summary, in its own shape | sy-core's response shape |
| `tee` | **cipher only**: AES-256-GCM sealing of the server's key files | the file format, the TPM / SGX / keyring key sources, the key cache |

Two demo credentials stand in for a user store. `notes` is the probe's own resource; sy-core has no such thing.

**What stands between this and a port:**

- **The database.** sy-core's schema is PostgreSQL: three `.sql` files, 7,121 lines, 206 tables, all of it still in
  `packages/core`. Its SQL uses 15 `ON CONFLICT` clauses and 164 `RETURNING`; patra has neither, nor UNIQUE constraints.
  majra 2.13.1 ships a PostgreSQL client with SCRAM and verified TLS. Its public functions take finished SQL text, so
  bound parameters and a connection pool are still to be written.
- **`brain`.** mneme and daimon are applications with no library bundle. hoosh ships a client bundle.
- **OIDC login and WebAuthn.** No Cyrius library has an OIDC client, or any WebAuthn. bote has the parts of one: PKCE
  S256, JWKS, and RS256 / ES256 verification.

## AGNOS libraries SY could use (built and called on 6.7.24, 2026-12-25)

| library | usable from Cyrius now? |
|---|---|
| bhava 3.1.3 | **Yes**, `dist/bhava.cyr`. Its answers match Rust bhava 2.0.0 byte for byte on what sy-core's `ecosystem/personality.rs` calls. |
| majra 2.13.1 | **Yes**, `dist/majra.cyr` and `-signed`. `-backends` needs the full sandhi. The one-level topic wildcard is `+`, not `*`, and `matches_pattern` takes its arguments the other way round. |
| bote 3.8.15 | **Yes**, `dist/bote-core.cyr` (JSON-RPC, tool registry). `dist/bote.cyr` (HTTP, JWT, PKCE, JWKS) needs the full sandhi and majra pinned to 2.13.1. It has no MCP client. |
| szal 2.3.3 | **Not as shipped.** Its only bundle, `dist/szal-mcp.cyr`, does not compile since cyrius 6.7.22 (`_fs_entry` clashes with `lib/fs.cyr`). With that one name changed it does. The workflow engine is in no bundle. |
| kavach 3.14.9 | **Yes, for confinement**, `dist/kavach-confine.cyr`. Not needed for `sandbox`, which only reports what the kernel offers. |
| thoth 0.63.2 | **As a program, not a library.** `thoth acp` serves chat sessions over JSON-RPC on stdio; a prompt was not tried, as it needs a model. It has no `[lib]` and handles one turn at a time per process. |

THOTH is meant to become SY's chat and coding-agent surface, so those parts of SY are not ported here.

## Source

| file | |
|---|---|
| `src/main.cyr` | routes, the notes resource, startup |
| `src/httpd.cyr` | JSON and file responses, body access, over sandhi |
| `src/db.cyr` | one patra handle per worker thread, the tables, the notes' ids |
| `src/crypto.cyr` | `crypto` on sigil, and the server's Ed25519 identity |
| `src/jwt.cyr`, `src/permissions.cyr`, `src/revocation.cyr`, `src/auth.cyr` | `auth`: tokens, RBAC, logged-out tokens, the routes and the login limits |
| `src/audit_chain.cyr`, `src/audit.cyr` | `audit`: the chain; the key, the events and the routes |
| `src/sandbox.cyr` | `sandbox` |
| `src/privacy.cyr`, `src/security.cyr` | `privacy`; its two routes |
| `src/types.cyr` | `types`; tested, not part of the server |
| `src/hwprobe.cyr`, `src/tee.cyr` | see the table above |
| `web/app.tsx` | the frontend; `web/app.js` is generated from it |

Constraints worth knowing before changing any of it:

- patra handles belong to the thread that opened them: always go through `db()`.
- Thread-local slots 0–15 are the application's; 13 (Argon2) and 15 (`db()`) are taken.
- An audit entry is written, and synced to disk, by the request that causes it.
- The global heap never gives memory back. What depends on the size of a request or of the data comes from
  `request_mem()` or `mem_new()` (`src/httpd.cyr`). What is left still grows, by 0.5 to 12 KB for each request; a sign-in
  takes the most.
- A handler's memory from either is gone when it returns: copy what must stay.
- Listing or verifying the audit chain reads every entry. On a busy machine, verifying 5,000, 10,000 and 40,000 took
  0.21, 0.45 and 1.8 s, and listing 20 of them 0.21, 0.38 and 1.6 s.
- Four clients keep a listener busy for 5 seconds by sending nothing and for 10 by sending slowly. There is no limit on
  how slowly they read an answer, which matters once the list of notes is 1 to 3 MB.
- Read the chain only through `_page_before_a()` in `src/audit_chain.cyr`. patra can lead two queries to different rows
  when its index has been edited, so what one shows and another verifies would not be the same.
- `lib/` is generated. After changing a pin: `cyrius lib sync --full`, then `cyrius deps`. Without `--full`, libraries
  that arrive through others (sigil) can stay at the old version.

## Tests

`tests/run.sh` builds and runs all of it.

| | count |
|---|---|
| `src/test.cyr`: patra, sandhi, libro, ai-hwaccel, sigil, key files, Argon2id | 9 checks |
| `tests/audit.tcyr` | 574 assertions |
| `tests/auth.tcyr` | 42 |
| `tests/crypto.tcyr` | 162 |
| `tests/db.tcyr` | 19 |
| `tests/jwt.tcyr` | 195 |
| `tests/permissions.tcyr` | 64 |
| `tests/privacy.tcyr` | 262 |
| `tests/sandbox.tcyr` | 410, and 1 skipped without a live comparison |
| `tests/types.tcyr` | 1,204 |
| `tests/verify.py`: the running server over HTTP and HTTPS | 183 checks |
| `tests/ui_check.mjs`: the emitted frontend against the server | 96 checks |

`tests/oracle/` holds the expected values that come from running sy-core's own code, and the scripts that regenerate
them: `rbac`, `sandbox`, `privacy` and `types` compile the committed Rust, `audit` runs the committed TypeScript.
`tests/concurrency_repro.sh` is a guard for a fixed cyrius bug, and `tests/yeo-cy-test.{tcyr,bcyr,fcyr}` are
scaffold stubs.

## Next

1. `auth`: the user store and API keys, in place of the two demo credentials.
2. Bound parameters in majra's PostgreSQL client, then a home for the schema outside `packages/core`.
3. bhava in place of the TypeScript stub: the smallest library adoption that adds behaviour SY lacks today.

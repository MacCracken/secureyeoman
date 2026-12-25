#!/usr/bin/env python3
"""End-to-end verification of the running server.

Usage (from the project root, after `./build.sh`):
    python3 tests/verify.py
Exits 0 if all scenarios pass, 1 otherwise. It starts and stops its own servers on 127.0.0.1:8080 and
:8443, which must be free. Scenarios 0-21 and 23 use yeo.patra and yeo-*.key here (gitignored, removed at
the start); the others run in temporary directories. Needs cert.pem and key.pem (build.sh
mints them), `openssl`, and no privileges.

  0. an admin's and an operator's sign-in
  1. health
  2. 13-case CRUD lifecycle (get/404/400/update/404-on-missing-delete/405/trailing-slash)
  3. injection + unicode round-trip + restart persistence
  4. 250 concurrent POSTs -> 250 unique ids (echoed via last_insert_id, all of them stored)
  5. slow-client isolation (2 of 4 workers held; /api/health stays fast)
  6. request-smuggling rejects (CL+TE conflict, duplicate CL -> 400; sane -> 200)
  7. SIGPIPE survival (client disconnects mid-exchange; server stays up)
  8. rows_affected concurrency probe (concurrent PUTs to existing + missing ids)
  9. HTTPS on :8443 (TLS 1.2 and 1.3): CRUD over TLS, real cert verification (untrusted cert
     rejected), the same database as HTTP, ALPN http/1.1
 10. concurrent HTTPS POSTs -> all succeed, server stays up
 11. concurrent read-during-write correctness: every read answers, and never with a torn body
 12. the audit chain, format 1.0.0: recomputed here; what is recorded and what is not; the query routes
     against the same filters applied here; bounds, repeated parameters; every route needs its
     permission; the chain survives a restart, catches an edited file, and verifies after retention
 13. hwprobe → ai-hwaccel accelerator summary; b. sandbox capabilities and their permission;
     c. the frontend, byte for byte; d. data-loss-prevention: classify and scan answer as sy-core does
 14. crypto → sigil Ed25519: the signed head is the chain's, and openssl verifies it
 15. auth → HS256 JWT sessions; 16. RBAC: an unmapped route is admin only (401 vs 403)
 17. persistent keys across restart; 18. tee → the key files are AES-256-GCM, opened here
 19. RBAC on note writes (create/update=brain:write, delete=admin, reads public) and on the audit
     routes; a token narrower than its role
 20. sign-in admission control; 21. the per-address limit, which sign-in and refresh share, and its
     refill (tests/auth.tcyr has several addresses and a full table); clients that connect and send nothing
 22. sessions: single-use refresh under a race, verify, logout across a restart, remember me
 23. memory stays flat over request bodies, /app.js, large notes and audit pages; JSON that does not
     fit a request's memory is refused
 24. what every answer carries: 415 for a body not declared as JSON, 413 past 16 KB on the auth routes,
     its own media type, two security headers and no CORS header
 25. the JWT secret from the environment, its predecessor, and weak secrets and keys ignored
 26. SY_SEAL_KEY: the key files are private, open with it alone, and outlive a start with another
 27. what the server refuses to start with: an unusable key file, seal key, certificate or frontend; the
     kinds of TLS key it takes, and the pair that gen-certs.sh makes
 28. both listeners are on loopback only, and a port that is taken ends the server
 29. faults: a full disk while serving and at the first start, and a database cut to nothing

Note writes need a session, so req() and https_req() send the admin's token with them; pass
token=None for the requests that must be refused.
"""
import atexit, base64, contextlib, hashlib, hmac, http.client, json, os, random, resource, shutil, signal, socket, ssl
import subprocess, sys, tempfile, threading, time, urllib.error, urllib.request, uuid

HOST, PORT = "127.0.0.1", 8080
HTTPS_HOST, HTTPS_PORT = "localhost", 8443   # cert SAN: DNS:localhost, IP:127.0.0.1
BIN = os.path.abspath("build/yeo-cy-test")
DB = "yeo.patra"
AUDIT_KEY = "verify-py-signing-key-of-at-least-32-bytes"   # SECUREYEOMAN_SIGNING_KEY for the audit chain
AUTH_KEY = "yeo-auth.key"      # persisted HS256 secret (0600)
IDENTITY_KEY = "yeo-identity.key"  # persisted Ed25519 seed (0600)
ADMIN_PW, USER_PW = "changeme", "user1234"   # demo credentials → admin / operator roles
JWT_SECRET = "verify-py-jwt-secret-of-at-least-32-bytes"
OLD_JWT_SECRET = "verify-py-previous-secret-of-at-least-32"
DEV_SEAL_KEY = "INSECURE-DEV-KEY-set-SY_SEAL_KEY-in-production"   # what src/tee.cyr uses without SY_SEAL_KEY
passes, fails = [], []

# req() and https_req() attach AUTH_TOKEN, an admin's, to the methods that change something, so the
# CRUD scenarios need not mention it.
_USE_GLOBAL = object()   # sentinel: "use the module-global AUTH_TOKEN"
AUTH_TOKEN = None
_MUTATION_METHODS = ("POST", "PUT", "DELETE")

def ok(name):   passes.append(name); print(f"  \033[32mPASS\033[0m {name}")
def bad(name, why=""): fails.append((name, why)); print(f"  \033[31mFAIL\033[0m {name}  {why}")

def check(name, got, want):
    if got == want: ok(name)
    else: bad(name, f"got {got!r}, want {want!r}")

def scenario(run):
    """Runs a scenario where it is defined. An exception fails it, and the rest still run."""
    try: run()
    except Exception as e: bad(run.__name__, f"{type(e).__name__}: {e}")

# ── server lifecycle ──
# Every server started here is tracked and reaped on any exit, and a busy port is refused, so that no
# run tests a server another run left behind.
_SERVERS = []
_WORK = tempfile.TemporaryDirectory(prefix="yeo-verify-")

def _reap_servers():
    for p in list(_SERVERS): stop_server(p)

atexit.register(_reap_servers)
# SIGTERM (e.g. a CI step timeout) → a normal exit, so the atexit reaper still runs.
signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))

def _port_in_use(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0

def server_dir(like=None, files={}):
    """A new directory a server can run in, with the key files of the one at `like`. `files` then sets
    single files: bytes are the content, None removes it, a str makes it a symbolic link to that path."""
    d = tempfile.mkdtemp(dir=_WORK.name)
    for f in ("cert.pem", "key.pem"): shutil.copy(f, d)
    for f in (AUTH_KEY, IDENTITY_KEY) if like else (): shutil.copy(os.path.join(like, f), d)
    os.symlink(os.path.abspath("web"), os.path.join(d, "web"))
    for f, content in files.items():
        path = os.path.join(d, f)
        if os.path.lexists(path): os.remove(path)
        if isinstance(content, str): os.symlink(content, path)
        elif content is not None:
            with open(path, "wb") as out: out.write(content)
    return d

def launch(cwd=".", restore_signals=True, **env):
    """A server process, whose output collects in `.output`. An `env` value of None unsets a variable.
    The suite signs in and refreshes far more often than the limit allows, so the default burst is high.
    The umask is the usual one, so that a key file is private only if the server makes it so."""
    use = {k: v for k, v in os.environ.items() if not k.startswith(("SY_", "SECUREYEOMAN_"))}
    use |= {"SY_LOGIN_BURST": 10000, "SECUREYEOMAN_SIGNING_KEY": AUDIT_KEY} | env
    p = subprocess.Popen([BIN], cwd=cwd, env={k: str(v) for k, v in use.items() if v is not None},
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace",
                         restore_signals=restore_signals, umask=0o022)
    _SERVERS.append(p)
    p.output = []
    def collect():
        for line in p.stdout: p.output.append(line)
    p.reader = threading.Thread(target=collect, daemon=True)
    p.reader.start()
    return p

def start_server(**kw):
    busy = [port for port in (PORT, HTTPS_PORT) if _port_in_use(port)]
    if busy:
        raise SystemExit(f"port(s) {busy} already in use — a stale yeo-cy-test from an earlier "
                         "run? (`pkill -x yeo-cy-test`). Refusing to test a server this run "
                         "did not start.")
    p = launch(**kw)
    t0 = time.time()
    while p.poll() is None and time.time() - t0 < 10:
        if wait_ready(timeout=0.1): return p
    stop_server(p)
    raise RuntimeError(f"the server did not start (exit code {p.returncode}): {''.join(p.output)}")

def stop_server(p):
    p.terminate()
    try: p.wait(timeout=5)
    except subprocess.TimeoutExpired: p.kill(); p.wait()
    p.reader.join(timeout=5)
    if p in _SERVERS: _SERVERS.remove(p)

@contextlib.contextmanager
def server(**kw):
    p = start_server(**kw)
    try: yield p
    finally: stop_server(p)

def printed(p, text, timeout=5):
    """Has the server printed `text`? Its output arrives a moment after the answer that caused it."""
    t0 = time.time()
    while text not in "".join(p.output):
        if time.time() - t0 > timeout: return False
        time.sleep(0.01)
    return True

def key_files(d):
    """What is at the two key paths: a file's bytes, a link's target, or None."""
    out = {}
    for f in (AUTH_KEY, IDENTITY_KEY):
        path = os.path.join(d, f)
        if os.path.islink(path): out[f] = os.readlink(path)
        else: out[f] = open(path, "rb").read() if os.path.exists(path) else None
    return out

def refusals(cases):
    """Starts every (name, directory, launch arguments, message) at once and returns those that went wrong.
    Each server must end with exit code 1, say why, and leave the key files alone."""
    before = [key_files(d) for _, d, _, _ in cases]
    running = [launch(cwd=d, **kw) for _, d, kw, _ in cases]
    deadline, wrong = time.time() + 10, {}
    for (name, d, _, message), files, p in zip(cases, before, running):
        try: p.wait(timeout=max(0.1, deadline - time.time()))
        except subprocess.TimeoutExpired: pass
        code = p.returncode
        stop_server(p)
        said = message in "".join(p.output)
        if (code, said, key_files(d) == files) != (1, True, True):
            wrong[name] = f"exit code {code}, key files kept: {key_files(d) == files}, output: {p.output}"
    return wrong

# ── requests ──

def wait_ready(timeout=10):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            with urllib.request.urlopen(f"http://{HOST}:{PORT}/api/health", timeout=1) as r:
                if r.status == 200: return True
        except Exception:
            time.sleep(0.02)
    return False

def call(method, path, token=None, body=None, media="application/json", **headers):
    """One request: (status, body, headers), a JSON body decoded. `body` is sent as JSON, or as it is when
    it is bytes."""
    if token: headers["Authorization"] = "Bearer " + token
    if body is not None and media: headers["Content-Type"] = media
    c = http.client.HTTPConnection(HOST, PORT, timeout=30)
    try:
        c.request(method, path, body if body is None or isinstance(body, bytes) else json.dumps(body).encode(), headers)
        r = c.getresponse()
        text = r.read().decode()
    finally: c.close()
    try: return r.status, json.loads(text), r.headers
    except ValueError: return r.status, text, r.headers

def areq(method, path, tok, body=None, **kw):
    return call(method, path, tok, body, **kw)[:2]

def code(*args, **kw):
    return call(*args, **kw)[0]

def whoami(token):
    """(status, body) of GET /api/v1/auth/me."""
    return areq("GET", "/api/v1/auth/me", token)

def b64url(data): return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

def token_part(token, i):
    """The header (0) or the claims (1) of a token, decoded."""
    part = token.split(".")[i]
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))

def mint(key=JWT_SECRET, **claims):
    """An access token for the admin, signed here with `key` (RFC 7515, HS256). `claims` changes its claims."""
    now = int(time.time())
    payload = {"sub": "admin", "role": "admin", "permissions": [], "jti": str(uuid.uuid4()), "type": "access",
               "iat": now, "exp": now + 900, "iss": "secureyeoman", "aud": "secureyeoman-api"} | claims
    text = b64url(b'{"typ":"JWT","alg":"HS256"}') + "." + b64url(json.dumps(payload).encode())
    return text + "." + b64url(hmac.digest(key if isinstance(key, bytes) else key.encode(), text.encode(), "sha256"))


def req(method, path, body=None, timeout=30, token=_USE_GLOBAL):
    data = body.encode() if isinstance(body, str) else body
    r = urllib.request.Request(f"http://{HOST}:{PORT}{path}", data=data, method=method)
    if data is not None: r.add_header("Content-Type", "application/json")
    tok = AUTH_TOKEN if token is _USE_GLOBAL else token
    if tok and method in _MUTATION_METHODS:
        r.add_header("Authorization", "Bearer " + tok)
    try:
        with urllib.request.urlopen(r, timeout=timeout) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()

def raw(payload, read=True, close_early=False, timeout=5):
    s = socket.create_connection((HOST, PORT), timeout=timeout)
    s.sendall(payload if isinstance(payload, bytes) else payload.encode())
    if close_early:
        s.close(); return b""
    if not read:
        return s
    s.settimeout(timeout); buf = b""
    try:
        while True:
            chunk = s.recv(4096)
            if not chunk: break
            buf += chunk
    except socket.timeout:
        pass
    s.close(); return buf

def status_of(raw_resp):
    try: return int(raw_resp.split()[1])
    except Exception: return -1

def _https_ctx():
    return ssl.create_default_context(cafile="cert.pem")   # trust the probe's self-signed CA

def https_req(method, path, body=None, ctx=None, timeout=5, token=_USE_GLOBAL):
    data = body.encode() if isinstance(body, str) else body
    r = urllib.request.Request(f"https://{HTTPS_HOST}:{HTTPS_PORT}{path}", data=data, method=method)
    if data is not None: r.add_header("Content-Type", "application/json")
    tok = AUTH_TOKEN if token is _USE_GLOBAL else token
    if tok and method in _MUTATION_METHODS:
        r.add_header("Authorization", "Bearer " + tok)
    try:
        with urllib.request.urlopen(r, timeout=timeout, context=ctx or _https_ctx()) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()

def tls_agreed(newest, timeout=5, cert="cert.pem"):
    """The TLS version and ALPN protocol agreed with a client that knows TLS 1.2 to `newest` and trusts `cert`."""
    ctx = ssl.create_default_context(cafile=cert)
    ctx.maximum_version = newest
    ctx.set_alpn_protocols(["http/1.1"])
    with socket.create_connection((HTTPS_HOST, HTTPS_PORT), timeout=timeout) as rs:
        with ctx.wrap_socket(rs, server_hostname=HTTPS_HOST) as ss:
            return ss.version(), ss.selected_alpn_protocol()

def wait_https(timeout=10):
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            st, _ = https_req("GET", "/api/health", timeout=1)
            if st == 200: return True
        except Exception:
            time.sleep(0.05)
    return False

# ── cleanup ──
for f in (DB, AUTH_KEY, IDENTITY_KEY):
    try: os.remove(f)
    except FileNotFoundError: pass

print("=== build/ present ===", os.path.exists(BIN))
srv = start_server()

# 0. Sign in as the admin, whose token req() and https_req() send, and as the operator. The signing
#    key is kept in yeo-auth.key, so both tokens stay valid over the restarts below.
_st_boot, _lb_boot = areq("POST", "/api/v1/auth/login", None, {"password": ADMIN_PW})
_st_op, _lb_op = areq("POST", "/api/v1/auth/login", None, {"password": USER_PW})
if (_st_boot, _st_op) != (200, 200): raise SystemExit(f"0. sign-in answered {_st_boot} and {_st_op}")
AUTH_TOKEN, OPERATOR_TOKEN = _lb_boot["accessToken"], _lb_op["accessToken"]
ok("0. the admin and the operator sign in")

# 1. health
st, b = req("GET", "/api/health")
j = json.loads(b)
(ok if st == 200 and j.get("status") == "ok" else bad)("1. health -> 200 {status:ok}")

# 2. CRUD lifecycle
_t0 = int(time.time())          # the server's clock may be a few ms behind this one
st, b = req("POST", "/api/notes", '{"body":"first note"}')
n1 = json.loads(b); id1 = n1.get("id")
(ok if st == 201 and id1 and n1.get("body") == "first note" else bad)(f"2a. POST create -> 201 id={id1}")
check("2a. created is the time in seconds", _t0 - 1 <= n1.get("created", 0) <= time.time(), True)

st, b = req("GET", f"/api/notes/{id1}")
(ok if st == 200 and json.loads(b).get("body") == "first note" else bad)("2b. GET by id -> 200 verbatim")

st, _ = req("GET", "/api/notes/999999")
(ok if st == 404 else bad)(f"2c. GET missing id -> 404 (got {st})")

check("2d. GET, PUT and DELETE with an id that is no number are 400",
      [code("GET", "/api/notes/abc"), code("PUT", "/api/notes/abc", AUTH_TOKEN, {"body": "x"}),
       code("DELETE", "/api/notes/abc", AUTH_TOKEN)], [400] * 3)

inj = "updated O'Brien'; DROP TABLE notes-- \"x\""
st, b = req("PUT", f"/api/notes/{id1}", json.dumps({"body": inj}))
(ok if st == 200 and json.loads(b).get("body") == inj else bad)("2e. PUT update (injection payload) -> 200")

st, b = req("GET", f"/api/notes/{id1}")
check("2f. GET after update -> verbatim injection text, and the time it was created",
      (st, json.loads(b)), (200, {"id": id1, "body": inj, "created": n1.get("created")}))

st, _ = req("PUT", "/api/notes/999999", '{"body":"x"}')
(ok if st == 404 else bad)(f"2g. PUT missing id -> 404 (got {st})")
check("2g. PUT without a text body -> 400",
      [code("PUT", f"/api/notes/{id1}", AUTH_TOKEN, body) for body in ({}, {"body": 5}, b"{", None)], [400] * 4)

st, _ = req("DELETE", f"/api/notes/{id1}")
(ok if st == 200 else bad)(f"2h. DELETE -> 200 (got {st})")

st, _ = req("GET", f"/api/notes/{id1}")
(ok if st == 404 else bad)(f"2i. GET after delete -> 404 (got {st})")

st, _ = req("DELETE", f"/api/notes/{id1}")
(ok if st == 404 else bad)(f"2j. DELETE again (404-on-missing via rows_affected) -> 404 (got {st})")
given = [id1]
for _ in range(3):
    given.append(areq("POST", "/api/notes", AUTH_TOKEN, {"body": "x"})[1]["id"])
    req("DELETE", f"/api/notes/{given[-1]}")
check("2j. a deleted note's id is not given to another", given, [id1 + i for i in range(4)])

st = status_of(raw(f"PATCH /api/notes/{id1} HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n"))
(ok if st == 405 else bad)(f"2k. PATCH (unmapped method) -> 405 (got {st})")

st = status_of(raw("GET /api/notes/ HTTP/1.1\r\nHost: x\r\n\r\n"))
(ok if st == 404 else bad)(f"2l. GET /api/notes/ (trailing slash) -> 404 (got {st})")

st, b = req("GET", "/api/notes")
(ok if st == 200 and isinstance(json.loads(b), list) else bad)("2m. GET list -> 200 array")

# 3. injection + unicode round-trip + restart persistence
body3 = "O'Brien'; DROP TABLE notes--  ☃ 日本語 \U0001f512"
st, b = req("POST", "/api/notes", json.dumps({"body": body3}))
n3 = json.loads(b); id3 = n3.get("id")
(ok if st == 201 and n3.get("body") == body3 else bad)("3a. POST unicode+injection -> 201 verbatim")
newest = areq("POST", "/api/notes", AUTH_TOKEN, {"body": "x"})[1]["id"]
req("DELETE", f"/api/notes/{newest}")
stop_server(srv)
srv = start_server()  # restart: must reload from yeo.patra
check("3a. nor is one deleted before a restart",
      areq("POST", "/api/notes", AUTH_TOKEN, {"body": "x"})[1]["id"] > newest, True)
st, b = req("GET", f"/api/notes/{id3}")
(ok if st == 200 and json.loads(b).get("body") == body3 else bad)("3b. survives restart, byte-identical")
# table intact: injection did not execute (list still works, contains the row)
st, b = req("GET", "/api/notes")
rows = json.loads(b)
(ok if st == 200 and any(r.get("id") == id3 for r in rows) else bad)("3c. notes table intact after injection payload")

# 4. 250 concurrent POSTs -> unique ids
N = 250
ids, errs, lock = [], [], threading.Lock()
def worker(i):
    try:
        st, b = req("POST", "/api/notes", json.dumps({"body": f"c{i}"}))
        if st == 201:
            with lock: ids.append(json.loads(b)["id"])
        else:
            with lock: errs.append(st)
    except Exception as e:
        with lock: errs.append(str(e))
ts = [threading.Thread(target=worker, args=(i,)) for i in range(N)]
for t in ts: t.start()
for t in ts: t.join()
uniq = len(set(ids))
# Cross-check: every ECHOED id (via last_insert_id) must be a real STORED id
# (subset, since the table may hold pre-existing rows from earlier scenarios). A
# shared-handle last_insert_id race echoes another worker's id -> a duplicate
# echo or an echoed id absent from storage. Subset + full uniqueness catches it.
st, b = req("GET", "/api/notes")
stored = [r["id"] for r in json.loads(b)]
sub = set(ids).issubset(stored)
(ok if uniq == N and len(ids) == N and not errs and sub else bad)(
    f"4. {N} concurrent POSTs -> {len(ids)} ok, {uniq} unique, {len(errs)} errs, echoed⊆stored:{sub}")
check("4. the list is in the order of the ids", stored == sorted(stored), True)

# 5. slow-client isolation: hold 2 of 4 workers with partial requests, time health
holders = []
for _ in range(2):
    s = socket.create_connection((HOST, PORT), timeout=5)
    s.sendall(b"GET /api/health HTTP/1.1\r\nHost: x\r\n")  # headers incomplete -> worker blocks in recv
    holders.append(s)
time.sleep(0.2)
t0 = time.time(); st, _ = req("GET", "/api/health", timeout=3); dt = (time.time() - t0) * 1000
(ok if st == 200 and dt < 500 else bad)(f"5. health served while 2/4 workers held ({dt:.0f}ms)")
for s in holders:
    try: s.close()
    except Exception: pass

# 6. request-smuggling rejects
clte = ("POST /api/notes HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n"
        "Transfer-Encoding: chunked\r\n\r\n0\r\n\r\n")
st = status_of(raw(clte))
(ok if st == 400 else bad)(f"6a. CL+TE conflict -> 400 (got {st})")

dupcl = "POST /api/notes HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nhello"
st = status_of(raw(dupcl))
(ok if st == 400 else bad)(f"6b. duplicate Content-Length -> 400 (got {st})")

# With the admin's token, so that only the framing could be refused.
sane_body = '{"body":"ok"}'
sane = (f"POST /api/notes HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer {AUTH_TOKEN}\r\n"
        f"Content-Length: {len(sane_body)}\r\n\r\n{sane_body}")
st = status_of(raw(sane))
(ok if st in (200, 201) else bad)(f"6c. sane request -> 2xx (got {st})")

# 7. SIGPIPE survival: send a request that elicits a body, then close before reading
for i in range(10):
    raw(f"GET /api/notes HTTP/1.1\r\nHost: x\r\n\r\n", close_early=True)
    time.sleep(0.01)
time.sleep(0.2)
alive = wait_ready(timeout=3)
st, _ = (req("GET", "/api/health") if alive else (-1, ""))
(ok if alive and st == 200 else bad)("7. server survives 10 mid-exchange client disconnects (no SIGPIPE death)")

# 8. rows_affected concurrency probe: concurrent PUTs to EXISTING and MISSING ids.
#    Under connection-per-thread each worker reads patra_rows_affected on its OWN
#    handle, so the UPDATE + readback can't be split by another worker's write.
#    Mix existing/missing under load and count misclassifications — an existing id
#    misread as 404, or a missing id as 200, would mean the per-handle model broke.
K = 60
ex_ids = []
for i in range(K):
    st, b = req("POST", "/api/notes", json.dumps({"body": f"e{i}"}))
    ex_ids.append(json.loads(b)["id"])
miss_ids = [10_000_000 + i for i in range(K)]
res8 = {"existing": [], "missing": []}
lock8 = threading.Lock()
def put_probe(idv, kind):
    st, _ = req("PUT", f"/api/notes/{idv}", '{"body":"probe"}')
    with lock8: res8[kind].append(st)
th8 = ([threading.Thread(target=put_probe, args=(i, "existing")) for i in ex_ids] +
       [threading.Thread(target=put_probe, args=(i, "missing")) for i in miss_ids])
for t in th8: t.start()
for t in th8: t.join()
false_404 = sum(1 for s in res8["existing"] if s != 200)
false_200 = sum(1 for s in res8["missing"] if s != 404)
(ok if false_404 == 0 and false_200 == 0 else bad)(
    f"8. rows_affected concurrency: existing->!200={false_404}, missing->!404={false_200} (race if >0)")

# 9. HTTPS (TLS 1.2 and 1.3 via tls_native) on :8443, alongside HTTP.
if not wait_https():
    bad("9. HTTPS listener not ready on :8443")
else:
    st, b = https_req("GET", "/api/health")
    (ok if st == 200 and json.loads(b).get("status") == "ok" else bad)(
        "9a. HTTPS GET /api/health -> 200 (cert verified)")

    # full CRUD over TLS (body + path params + patra, all over the encrypted conn)
    st, b = https_req("POST", "/api/notes", json.dumps({"body": "tls O'Brien'; DROP-- ☃"}))
    nid = json.loads(b).get("id") if st == 201 else None
    (ok if st == 201 and nid else bad)(f"9b. HTTPS POST create -> 201 id={nid}")
    st, b = https_req("GET", f"/api/notes/{nid}")
    (ok if st == 200 and json.loads(b).get("body") == "tls O'Brien'; DROP-- ☃" else bad)(
        "9c. HTTPS GET by id -> verbatim (injection/unicode safe over TLS)")
    st, _ = https_req("PUT", f"/api/notes/{nid}", json.dumps({"body": "tls upd"}))
    (ok if st == 200 else bad)(f"9d. HTTPS PUT -> 200 (got {st})")
    st, _ = https_req("DELETE", f"/api/notes/{nid}")
    (ok if st == 200 else bad)(f"9e. HTTPS DELETE -> 200 (got {st})")
    st, _ = https_req("GET", f"/api/notes/{nid}")
    (ok if st == 404 else bad)(f"9f. HTTPS GET after delete -> 404 (got {st})")

    # cert verification is REAL: a default context (no probe CA) must reject the
    # self-signed cert, not silently trust it.
    try:
        https_req("GET", "/api/health", ctx=ssl.create_default_context(), timeout=3)
        bad("9g. HTTPS rejects untrusted cert (default CA store)")
    except (ssl.SSLError, urllib.error.URLError):
        ok("9g. HTTPS rejects untrusted cert (default CA store) — verification is real")

    # shared backend: a note created over HTTP is visible over HTTPS (same patra).
    st, b = req("POST", "/api/notes", json.dumps({"body": "via-http"}))
    hid = json.loads(b).get("id")
    st, b = https_req("GET", f"/api/notes/{hid}")
    (ok if st == 200 and json.loads(b).get("body") == "via-http" else bad)(
        "9h. HTTP-created note readable over HTTPS (shared patra backend)")

    @scenario
    def tls_versions():
        newest = ssl.TLSVersion.TLSv1_3, ssl.TLSVersion.TLSv1_2
        check("9i. a client gets TLS 1.3, or 1.2 when it knows no newer, and ALPN selects http/1.1",
              [tls_agreed(version) for version in newest], [("TLSv1.3", "http/1.1"), ("TLSv1.2", "http/1.1")])

    # 10. Concurrent HTTPS: N simultaneous POSTs must all succeed with unique ids and the server must
    #     stay up. The TLS pool runs 4 workers, so this fails if the crypto stops being thread-safe.
    M = 60
    hids, herrs, hlock = [], [], threading.Lock()
    def https_worker(i):
        try:
            st, b = https_req("POST", "/api/notes", json.dumps({"body": f"tlsc{i}"}))
            if st == 201:
                with hlock: hids.append(json.loads(b)["id"])
            else:
                with hlock: herrs.append(st)
        except Exception as e:
            with hlock: herrs.append(str(e))
    hts = [threading.Thread(target=https_worker, args=(i,)) for i in range(M)]
    for t in hts: t.start()
    for t in hts: t.join()
    huniq = len(set(hids))
    (ok if huniq == M and len(hids) == M and not herrs else bad)(
        f"10. {M} concurrent HTTPS POSTs -> {len(hids)} ok, {huniq} unique, {len(herrs)} errs")

# 11. Concurrent read-during-write correctness. No lock of the server's own covers the read: patra copies
#     every TEXT payload to the heap while the query holds its shared flock. Hammer GET on a set of
#     multi-page unicode rows while writers PUT other valid bodies to the same ids; every request must
#     answer 200, and every body be a complete, accepted value (never a torn splice, bad UTF-8 or a JSON
#     parse failure).
r11_bodies = ["rw-" + str(i) + "-" + (chr(0x4e00 + i) * 1200) for i in range(6)]  # ~3.6KB, multi-page
r11_ids = []
for _b in r11_bodies:
    _st, _r = req("POST", "/api/notes", json.dumps({"body": _b}))
    r11_ids.append(json.loads(_r)["id"])
r11_valid = set(r11_bodies)
r11_viol, r11_reads, r11_lock, r11_stop = [], [0], threading.Lock(), {"s": False}
def r11_reader():
    while not r11_stop["s"]:
        idv = random.choice(r11_ids)
        try:
            st, b = req("GET", f"/api/notes/{idv}")
            body = json.loads(b).get("body")
            with r11_lock:
                r11_reads[0] += 1
                if st != 200: r11_viol.append(("read", st))
                elif body not in r11_valid: r11_viol.append(("torn", repr(body)[:48]))
        except Exception as e:
            with r11_lock: r11_viol.append(("exc", str(e)[:48]))
def r11_writer():
    for _ in range(50):
        try:
            st, _ = req("PUT", f"/api/notes/{random.choice(r11_ids)}", json.dumps({"body": random.choice(r11_bodies)}))
        except Exception as e: st = str(e)[:48]
        if st != 200:
            with r11_lock: r11_viol.append(("write", st))
r11_rt = [threading.Thread(target=r11_reader) for _ in range(6)]
r11_wt = [threading.Thread(target=r11_writer) for _ in range(4)]
for t in r11_rt + r11_wt: t.start()
for t in r11_wt: t.join()
r11_stop["s"] = True
for t in r11_rt: t.join()
r11_name = f"11. read-during-write: {r11_reads[0]} reads, none refused, torn or garbled (lock-free TEXT readback)"
if r11_reads[0] > 0 and not r11_viol: ok(r11_name)
else: bad(r11_name, f"{len(r11_viol)} were, such as {r11_viol[:3]}")

# 12. The audit chain (sy-core's `audit`, format 1.0.0). Every note mutation, login, logout and
#     refusal appends an entry whose HMAC covers its content and the hash of the entry before it.
#     After all the scenarios above, 250 + 60 CONCURRENT mutations included, the chain must verify —
#     by the server, and by the recomputation below, which shares no code with it.
def chain_entries(token=None):
    """Every entry, oldest first, page by page."""
    out, offset = [], 0
    while True:
        st, page = areq("GET", f"/api/v1/audit?limit=1000&offset={offset}", token or AUTH_TOKEN)
        if st != 200: raise SystemExit(f"audit list -> {st} {page}")
        out += page["entries"]; offset += 1000
        if len(out) >= page["total"]: return out[::-1]

def entry_hash(e):
    """The hash of an entry. All metadata here is strings, integers and booleans, for which Python's
    sorted compact JSON is JavaScript's."""
    covered = {k: e[k] for k in ("id", "correlationId", "event", "level", "message", "userId",
                                 "taskId", "metadata", "timestamp") if e[k] is not None}
    text = json.dumps(covered, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(text.encode()).hexdigest()

def recompute(entries, start="0" * 64, key=AUDIT_KEY):
    """What is wrong with the chain, or None."""
    prev = start
    for e in entries:
        h = entry_hash(e)
        sig = hmac.new(key.encode(), f"{h}:{prev}".encode(), hashlib.sha256).hexdigest()
        if e["previousHash"] != prev: return f"link of {e['id']}"
        if e["signature"] != sig: return f"signature of {e['id']}"
        prev = h
    return None

st, v = areq("POST", "/api/v1/audit/verify", AUTH_TOKEN)
chain = chain_entries()
(ok if st == 200 and v["valid"] is True and v["entriesChecked"] == len(chain) > 300 and recompute(chain) is None
    else bad)(f"12a. audit chain intact after all mutations ({len(chain)} entries; server: {v}; "
              f"recomputed here: {recompute(chain)})")

_st, _r = req("POST", "/api/notes", json.dumps({"body": "audit-delta"}))
_aid = json.loads(_r)["id"]
req("PUT", f"/api/notes/{_aid}", json.dumps({"body": "audit-delta-2"}))
req("DELETE", f"/api/notes/{_aid}")
new = chain_entries()[len(chain):]
(ok if [(e["event"], e["userId"], e["metadata"]) for e in new] ==
       [(f"note_{x}", "admin", {"noteId": _aid}) for x in ("created", "updated", "deleted")]
    else bad)(f"12b. create+update+delete -> {[e['event'] for e in new]}, by admin")

_total = areq("GET", "/api/v1/audit/stats", AUTH_TOKEN)[1]["totalEntries"]
_codes = [code("DELETE", "/api/notes/999999", AUTH_TOKEN), code("PUT", "/api/notes/999999", AUTH_TOKEN, {"body": "x"})]
check("12b. a delete and an update that match no note are not recorded",
      (_codes, areq("GET", "/api/v1/audit/stats", AUTH_TOKEN)[1]["totalEntries"]), ([404, 404], _total))

# 12c. Logins, refusals and logouts are recorded, with what sy-core records about them.
seen = len(chain) + 3
areq("POST", "/api/v1/auth/login", None, {"password": "not-the-password"})
_, _s = areq("POST", "/api/v1/auth/login", None, {"password": USER_PW, "rememberMe": True})
op = _s["accessToken"]
st_a, denied = areq("GET", "/api/v1/audit", op)
st_b, _ = areq("GET", "/api/admin", op)
areq("POST", "/api/v1/auth/logout", op)
areq("POST", "/api/v1/auth/login", None, {"password": ADMIN_PW})
new = [(e["event"], e["level"], e["message"], e["userId"], e["metadata"]) for e in chain_entries()[seen:]]
want = [
    ("auth_failure", "warn", "Invalid admin password", None, {"ip": "127.0.0.1"}),
    ("auth_success", "info", "User login", "user", {"ip": "127.0.0.1", "rememberMe": True}),
    ("permission_denied", "warn", "RBAC denied GET /api/v1/audit", "user",
     {"role": "operator", "method": "GET", "path": "/api/v1/audit", "resource": "audit", "action": "read"}),
    ("permission_denied", "warn", "RBAC denied GET /api/admin", "user",
     {"role": "operator", "method": "GET", "path": "/api/admin", "resource": None, "action": None}),
    ("auth_success", "info", "User logout", "user", None),
    ("auth_success", "info", "Admin login", "admin", {"ip": "127.0.0.1", "rememberMe": False})]
(ok if (st_a, st_b) == (403, 403) and denied.get("resource") == "audit" and new == want
    else bad)("12c. failed login, login, two refusals, logout and the admin's login are recorded" +
              ("" if new == want else f": {new}"))

# 12d. The query routes. A filtered answer must be what the same filter, written here, selects from the
#      whole chain. Which values count, and which are refused, is axum's answer for sy-core's AuditQuery.
@scenario
def audit_filters():
    every = chain_entries()[::-1]                         # newest first, as the routes answer
    times = sorted(e["timestamp"] for e in every)
    lo, hi = times[len(times) // 3], times[len(times) // 2]
    filters = {
        "event=note_created,note_deleted&userId=admin":
            lambda e: e["event"] in ("note_created", "note_deleted") and e["userId"] == "admin",
        "level=warn": lambda e: e["level"] == "warn",
        "level=,%20warn%20,error": lambda e: e["level"] in ("warn", "error"),
        "userId=user": lambda e: e["userId"] == "user",
        "userId=": lambda e: e["userId"] == "",           # an entry without a user has none, not ""
        "userId": lambda e: e["userId"] == "",
        "taskId=none": lambda e: e["taskId"] == "none",
        f"from={lo}": lambda e: e["timestamp"] >= lo,
        f"to={hi}": lambda e: e["timestamp"] <= hi,
        f"from={lo}&to={hi}": lambda e: lo <= e["timestamp"] <= hi,
        f"from={-2**63}&to={2**63 - 1}": lambda e: True}
    wrong, sizes = {}, []
    for q, wanted in filters.items():
        st, page = areq("GET", f"/api/v1/audit?{q}&limit=1000", AUTH_TOKEN)
        want = [e for e in every if wanted(e)]
        sizes.append(len(want))
        if (st, page.get("total"), page.get("entries")) != (200, len(want), want): wrong[q] = (st, page.get("total"))
    check(f"12d. /api/v1/audit filters as this script does ({sizes} of {len(every)} entries)", wrong, {})

    pages = {"": (50, 0), "limit=7&offset=3": (7, 3), "limit=0": (50, 0), "limit=-1": (50, 0), "limit=5000": (1000, 0),
             "offset=-1": (50, 0), f"offset={2**63 - 1}": (50, 2**63 - 1), "limit=%2B5": (5, 0), "%6Cimit=7": (7, 0),
             "zzz=1&zzz=2": (50, 0)}
    got = {}
    for q in pages:
        page = areq("GET", "/api/v1/audit?" + q, AUTH_TOKEN)[1]
        limit, offset = page.get("limit", 0), page.get("offset", 0)
        got[q] = (limit, offset, page.get("entries") == every[offset:offset + limit])
    check("12d. limit and offset: their defaults, bounds and echo", got, {q: (*p, True) for q, p in pages.items()})

    refused = ["level=info&level=warn", "userId=admin&userId=admin", "limit=5&limit=abc", "limit=5&%6cimit=5",
               "limit=ten", "limit=", "limit=+5", "from=1.5", f"to={2**63}", f"from={-2**63 - 1}"]
    check("12d. a repeated parameter and a value that is no i64 are refused",
          {q: code("GET", "/api/v1/audit?" + q, AUTH_TOKEN) for q in refused}, dict.fromkeys(refused, 400))

    one = every[0]
    ids = {one["id"]: (200, one), one["id"].replace("-", "%2D"): (200, one),
           **dict.fromkeys(("nope", "a" * 255, "a" * 256, "a" * 2000), (404, {"error": "Entry not found"}))}
    check("12d. one entry by its id, and unknown ids of any length",
          {i: areq("GET", f"/api/v1/audit/entries/{i}", AUTH_TOKEN) for i in ids}, ids)

    stats = areq("GET", "/api/v1/audit/stats", AUTH_TOKEN)[1]
    state = areq("GET", "/api/v1/audit/chain/status", AUTH_TOKEN)[1]
    check("12d. stats", (stats["totalEntries"], stats["chainValid"], stats["oldestEntry"]),
          (len(every), True, every[-1]["timestamp"]))
    check("12d. chain status", (state["chainIntegrity"], state["totalEntries"], state["brokenAt"]),
          ("valid", len(every), None))

@scenario
def audit_retention_bounds():
    path = "/api/v1/audit/retention"
    bodies = [({"maxAgeDays": 0}, 400), ({"maxAgeDays": 3651}, 400), ({"maxEntries": 99}, 400),
              ({"maxEntries": 10_000_001}, 400), ({"maxEntries": "100"}, 422), ({"maxAgeDays": 1.5}, 422),
              ({"maxAgeDays": 3650, "maxEntries": 10_000_000}, 200), ({"maxAgeDays": 1}, 200),
              ({"maxAgeDays": None, "maxEntries": None}, 200), ({}, 200), ([], 422), ([1], 422),
              (b'{"maxEntries": 100, "maxEntries": 100}', 422)]
    before = chain_entries()
    check(f"12d. retention takes 1-3650 days and 100-10,000,000 entries, and by default keeps all {len(before)} here",
          ([code("POST", path, AUTH_TOKEN, b) for b, _ in bodies], chain_entries() == before),
          ([want for _, want in bodies], True))

@scenario
def audit_permissions():
    entry = chain_entries()[0]["id"]
    routes = [("GET", p) for p in ("", "/entries", f"/entries/{entry}", "/stats", "/chain/status")]
    routes += [("POST", p) for p in ("/verify", "/repair", "/retention")]
    def codes(token):
        return {f"{m} {p}": code(m, "/api/v1/audit" + p, token, {} if m == "POST" else None) for m, p in routes}
    names = [f"{m} {p}" for m, p in routes]
    check("12d. every audit route is 401 without a token", codes(None), dict.fromkeys(names, 401))
    check("12d. every audit route is 403 for the operator", codes(OPERATOR_TOKEN), dict.fromkeys(names, 403))
    check("12d. repair is not offered, even to the admin", code("POST", "/api/v1/audit/repair", AUTH_TOKEN, {}), 501)

# 12e. Durability: the chain survives a restart.
before = chain_entries()
stop_server(srv)
srv = start_server()
(ok if chain_entries() == before and areq("GET", "/api/v1/audit/stats", AUTH_TOKEN)[1]["chainValid"] is True
    else bad)("12e. the chain survives a restart, entry for entry")

# 12f. Someone with the database file but not the key edits one word of history. The server says so
#      when it starts, names the entry, and is satisfied again once the word is put back.
target = next(e for e in before if e["event"] == "note_deleted")
def edit(old, new):
    stop_server(srv)
    with open(DB, "r+b") as f:
        data = f.read()
        row = data.index(target["id"].encode())           # the row's own STR cells follow its id
        at = data.index(old, row)
        f.seek(at); f.write(new)
    return start_server()
srv = edit(b"note_deleted", b"note_created")
check("12f. the server names the broken entry before anyone asks", printed(srv, target["id"]), True)
stats = areq("GET", "/api/v1/audit/stats", AUTH_TOKEN)[1]
status = areq("GET", "/api/v1/audit/chain/status", AUTH_TOKEN)[1]
st, v = areq("POST", "/api/v1/audit/verify", AUTH_TOKEN)
check("12f. asked for the edited entry itself, it answers 500 and says why",
      (areq("GET", f"/api/v1/audit/entries/{target['id']}", AUTH_TOKEN),
       printed(srv, "error: an audit entry does not match its signature")),
      ((500, {"error": "The entry does not match its signature"}), True))
srv = edit(b"note_created", b"note_deleted")
_, v2 = areq("POST", "/api/v1/audit/verify", AUTH_TOKEN)
(ok if stats["chainValid"] is False and v["valid"] is False
    and v["brokenAt"] == stats["chainBrokenAt"] == status["brokenAt"] == target["id"]
    and status["chainIntegrity"] == "broken"
    and v["error"] == "Signature verification failed" and v2["valid"] is True
    else bad)(f"12f. an edited database file is caught at the entry ({v.get('error')}), and verifies once restored")

# 23. The server gives back what a request took. Each kind below would keep tens of MB if its memory
#     came from the heap, which is never freed; a worker's first requests may add a few MB for good.
def resident_kb(p):
    with open(f"/proc/{p.pid}/status") as f: return next(int(line.split()[1]) for line in f if line.startswith("VmRSS"))

@scenario
def memory():
    def tree(n): return b'{"a":[' + b",".join([b"[]"] * n) + b"]}"          # 5400 make 16 KB
    check("23. a body whose JSON needs more than a request's memory is refused",
          areq("POST", "/api/notes", AUTH_TOKEN, tree(15000)), (400, {"error": "invalid JSON"}))
    big = [json.loads(req("POST", "/api/notes", json.dumps({"body": "n" * 60000}))[1])["id"] for _ in range(20)]
    kinds = {
        "400 tokens of 60 KB": (400, 401, ("GET", "/api/v1/auth/me", "x" * 60000)),
        "100 audit ids of 60 KB": (100, 404, ("GET", "/api/v1/audit/entries/" + "x" * 60000, AUTH_TOKEN)),
        "100 refresh bodies": (100, 422, ("POST", "/api/v1/auth/refresh", None, tree(5400))),
        "100 note bodies": (100, 400, ("POST", "/api/notes", AUTH_TOKEN, tree(5400))),
        "1000 /app.js": (1000, 200, ("GET", "/app.js")),
        "300 notes of 60 KB": (300, 200, ("GET", f"/api/notes/{big[0]}")),
        "30 lists of 1.2 MB of notes": (30, 200, ("GET", "/api/notes")),
        "30 audit pages of 1000": (30, 200, ("GET", "/api/v1/audit?limit=1000", AUTH_TOKEN))}
    for name, (count, want, request) in kinds.items():
        codes = {code(*request) for _ in range(10)}
        before = resident_kb(srv)
        codes |= {code(*request) for _ in range(count)}
        grown = (resident_kb(srv) - before) // 1024
        (ok if codes == {want} and grown < 10 else bad)(
            f"23. {name} leave memory flat ({grown} MB more, answers {codes})")
    for i in big: req("DELETE", f"/api/notes/{i}")

# 12g. Retention: the oldest entries go, and the rest still verifies from its recorded new start.
total = areq("GET", "/api/v1/audit/stats", AUTH_TOKEN)[1]["totalEntries"]
st, r = areq("POST", "/api/v1/audit/retention", AUTH_TOKEN, {"maxEntries": 100})
kept = chain_entries()
_, v = areq("POST", "/api/v1/audit/verify", AUTH_TOKEN)
rec = kept[-1]
(ok if st == 200 and r["deleted"] == total - 99 and r["totalEntries"] == len(kept) == 100 and v["valid"] is True
    and rec["event"] == "audit_retention_applied" and rec["userId"] == "admin"
    and rec["metadata"]["firstRetainedId"] == kept[0]["id"]
    and recompute(kept, rec["metadata"]["firstRetainedPreviousHash"]) is None
    else bad)(f"12g. retention removes {r.get('deleted')} of {total}; the remaining {len(kept)} verify")

# 13. hwprobe → ai-hwaccel — the second sy-core module ported in. GET /api/hwinfo
#     serves the host's accelerator summary, detected ONCE at startup via
#     registry_detect_no_exec() (no subprocess spawning) and cached. Assert 200 +
#     valid JSON + the expected summary keys with sane types. Hardware-agnostic (no
#     specific device asserted) so it passes on any host, incl. accelerator-less CI.
st, b = req("GET", "/api/hwinfo")
try: hw = json.loads(b) if st == 200 else {}
except Exception: hw = {}
_hwkeys = ("device_count", "has_accelerator", "total_memory_bytes",
           "accelerator_memory_bytes", "gpu_count", "tpu_count", "npu_count", "warnings")
_hwok = (st == 200 and all(k in hw for k in _hwkeys)
         and isinstance(hw.get("device_count"), int)
         and isinstance(hw.get("has_accelerator"), bool)
         and isinstance(hw.get("total_memory_bytes"), int))
(ok if _hwok else bad)(
    f"13. /api/hwinfo -> hw summary (devices={hw.get('device_count')}, gpu={hw.get('gpu_count')}, "
    f"mem={hw.get('total_memory_bytes')})")

# 13b. sandbox — what this kernel offers for confinement, compared with this script's own reading
#      of the same kernel. Of the default roles only admin holds `sandbox:read`.
def _kernel():
    def text(path):
        try: return open(path).read()
        except OSError: return ""
    release = tuple(int(x) for x in os.uname().release.split("-")[0].split(".")[:2])
    return {"seccomp": "\nSeccomp:" in text("/proc/self/status"), "landlock": release >= (5, 13),
            "cgroupV2": os.path.exists("/sys/fs/cgroup/cgroup.controllers") or "cgroup2" in text("/proc/mounts"),
            "namespaces": os.path.exists("/proc/self/ns/user")}
_here = _kernel()
caps = areq("GET", "/api/v1/sandbox/capabilities", AUTH_TOKEN)
health = areq("GET", "/api/v1/sandbox/health", AUTH_TOKEN)
refused = {(p, who): code("GET", "/api/v1/sandbox/" + p, token) for p in ("capabilities", "health")
           for who, token in (("nobody", None), ("operator", OPERATOR_TOKEN))}
check(f"13b. /api/v1/sandbox/capabilities and /health match this kernel: {caps[1]}", (caps, health),
      ((200, _here), (200, {"status": "ok", **{k: _here[k] for k in ("seccomp", "landlock", "cgroupV2")}})))
check("13b. both sandbox routes need sandbox:read", refused,
      {(p, who): c for p in ("capabilities", "health") for who, c in (("nobody", 401), ("operator", 403))})

# 13c. The frontend is served as it is on disk, over both listeners.
@scenario
def frontend():
    files = {"/": ("web/index.html", "text/html; charset=utf-8"),
             "/app.js": ("web/app.js", "text/javascript; charset=utf-8")}
    for path, (name, media) in files.items():
        with open(name, encoding="utf-8") as f: want = f.read()
        st, text, headers = call("GET", path)
        check(f"13c. GET {path} is {name}, over HTTP and HTTPS",
              (st, headers["Content-Type"], text == want, https_req("GET", path) == (200, want)),
              (200, media, True, True))

# 13d. Data-loss prevention. The levels, rules and findings are what sy-core's own classifier answers for
#      these texts (tests/oracle/privacy.sh HEAD 0 classify); the fields around them are routes/security.rs.
@scenario
def dlp_routes():
    known = [("Hello world, nothing sensitive here", "internal", [], [], []),
             ("Contact john@example.com or (555) 123-4567 about the proprietary plan", "confidential",
              ["email", "phone"], ["proprietary"], ["pii:email", "pii:phone", "keyword:confidential:proprietary"]),
             ("TOP SECRET: the key is AKIAIOSFODNN7EXAMPLE", "restricted",
              ["aws_access_key"], ["top secret"], ["secret:aws_access_key", "keyword:restricted:top secret"])]
    classify, scan = "/api/v1/security/dlp/classify", "/api/v1/security/dlp/scan"
    got, want = [], []
    for text, level, pii, keywords, rules in known:
        got.append(areq("POST", classify, AUTH_TOKEN, {"text": text, "contentId": "c-1"}))
        want.append((200, {"contentId": "c-1", "label": level, "confidence": 0.95 if rules else 0.6, "piiFound": pii,
                           "keywordsFound": keywords, "rulesTriggered": rules, "engine": "dlp-cyrius-v1"}))
        got.append(areq("POST", scan, AUTH_TOKEN, {"content": text, "destination": "mail"}))
        free = level == "internal"
        want.append((200, {"allowed": free, "blocked": not free, "destination": "mail", "level": level,
                           "matchedPolicies": rules, "piiFound": pii, "engine": "dlp-cyrius-v1"}))
    check("13d. dlp/classify and dlp/scan answer as sy-core does", got, want)

    made = [areq("POST", classify, AUTH_TOKEN, {"text": "x", **more})[1]["contentId"]
            for more in ({}, {"contentId": None})]
    check("13d. a contentId is made when none is given", ([uuid.UUID(i).version for i in made], made[0] != made[1]),
          ([7, 7], True))
    check("13d. the destination may be absent",
          areq("POST", scan, AUTH_TOKEN, {"content": "x"})[1]["destination"], None)

    wrong = [(classify, {"contentId": "x"}), (classify, {"text": 5}), (classify, {"text": "x", "contentId": 5}),
             (scan, {"text": "x"}), (scan, {"content": None}),
             (scan, {"content": "x", "destination": ["y"]}), (scan, b'{"content": "x", "content": "x"}'), (scan, b"{")]
    check("13d. a missing or mistyped field is 422, and text that is not JSON 400",
          [code("POST", path, AUTH_TOKEN, body) for path, body in wrong], [422] * 7 + [400])

    refusal = {"error": "Insufficient permissions", "statusCode": 403, "resource": "security", "action": "write",
               "role": "operator"}
    for path, body in ((classify, {"text": "x"}), (scan, {"content": "x"})):
        check(f"13d. {path} needs security:write",
              (code("POST", path, None, body), areq("POST", path, OPERATOR_TOKEN, body)), (401, (403, refusal)))

# 14. crypto → sigil — the third sy-core module, and the first server-side use of
#     sigil beyond TLS. The server holds an Ed25519 identity key: GET /api/pubkey
#     publishes it, and GET /api/audit, the public summary, signs the chain head (head_sig). INDEPENDENT
#     cross-check: openssl verifies head_sig against the pubkey — proving sigil's server signature
#     interoperates with a standard implementation, not just itself.
def ed25519_verifies(public, text, signature):
    """openssl's verdict on an Ed25519 signature; the key goes in as SubjectPublicKeyInfo (RFC 8410)."""
    d = tempfile.mkdtemp(dir=_WORK.name)
    paths = [os.path.join(d, name) for name in ("key", "text", "signature")]
    for path, data in zip(paths, (bytes.fromhex("302a300506032b6570032100") + public, text, signature)):
        with open(path, "wb") as f: f.write(data)
    return subprocess.run(["openssl", "pkeyutl", "-verify", "-pubin", "-keyform", "DER", "-inkey", paths[0], "-rawin",
                           "-in", paths[1], "-sigfile", paths[2]], stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL).returncode == 0

@scenario
def signed_head():
    entries = chain_entries()
    aud, pub = areq("GET", "/api/audit", None)[1], areq("GET", "/api/pubkey", None)[1]
    check("14. /api/audit gives the chain's length and the hash of its newest entry",
          (aud["entries"], aud["verified"], aud["head"]), (len(entries), True, entry_hash(entries[-1])))
    key, signature = bytes.fromhex(pub["pubkey"]), bytes.fromhex(aud["head_sig"])
    check("14. openssl verifies head_sig with the key of /api/pubkey, and for no other text",
          (pub["alg"], [ed25519_verifies(key, text.encode(), signature) for text in (aud["head"], aud["head"][1:])]),
          ("ed25519", [True, False]))

# 15. auth → JWT sessions (sy-core's `auth`). POST /api/v1/auth/login issues an access and a
#     refresh token; GET /api/v1/auth/me needs the access token. Wrong password → 401; no token /
#     a tampered one / a refresh token used as an access token → 401. The token is decoded here:
#     the nine claims sy-core writes, in its order.
st_login, lb = req("POST", "/api/v1/auth/login", json.dumps({"password": "changeme"}))
login = json.loads(lb) if st_login == 200 else {}
tok = login.get("accessToken", "")
st_bad, _bb = req("POST", "/api/v1/auth/login", json.dumps({"password": "not-the-password"}))

st_ok, me = whoami(tok)
st_noauth, _ = whoami(None)
st_tamper, _ = whoami(tok + "x")
st_refresh_as_access, _ = whoami(login.get("refreshToken", ""))
st_short, short_b = req("POST", "/api/v1/auth/login", json.dumps({"password": "1234567"}))

jwt_ok = False
try:
    _h, _p = token_part(tok, 0), token_part(tok, 1)
    jwt_ok = (_h.get("alg") == "HS256" and _h.get("typ") == "JWT"
              and list(_p) == ["sub", "role", "permissions", "jti", "type", "iat", "exp", "iss", "aud"]
              and _p["sub"] == "admin" and _p["permissions"] == ["*:*"] and _p["type"] == "access"
              and _p["exp"] - _p["iat"] == 900 and _p["iss"] == "secureyeoman" and _p["aud"] == "secureyeoman-api")
except Exception:
    jwt_ok = False

_c15 = (st_login == 200 and tok and st_bad == 401 and st_ok == 200
        and me == {"userId": "admin", "role": "admin", "permissions": ["*:*"], "authMethod": "Jwt"}
        and set(login) == {"accessToken", "refreshToken", "expiresIn", "tokenType"} and login["expiresIn"] == 900
        and st_noauth == 401 and st_tamper == 401 and st_refresh_as_access == 401 and jwt_ok
        and st_short == 400 and json.loads(short_b)["error"] == "Password must be at least 8 characters")
(ok if _c15 else bad)(
    f"15. JWT auth: login {st_login}/bad-pw {st_bad}/short-pw {st_short}/me {st_ok} userId={me.get('userId')}/"
    f"no-auth {st_noauth}/tampered {st_tamper}/refresh-as-access {st_refresh_as_access}/claims {jwt_ok}")

# 16. auth RBAC — sy-core's role table on a route it does not map. GET /api/admin is then admin
#     only: an admin token → 200, an operator token → 403 (authenticated but not allowed), no token
#     → 401. The refusal carries sy-core's own words.
_sa, _ab = req("POST", "/api/v1/auth/login", json.dumps({"password": "changeme"}))
_su, _ub = req("POST", "/api/v1/auth/login", json.dumps({"password": "user1234"}))
_ta = json.loads(_ab).get("accessToken", "") if _sa == 200 else ""
_tu = json.loads(_ub).get("accessToken", "") if _su == 200 else ""
_adm_a, _admj = areq("GET", "/api/admin", _ta)
_adm_u, _aub = areq("GET", "/api/admin", _tu)
_adm_n, _ = areq("GET", "/api/admin", None)
_meu, _meuj = whoami(_tu)
_c16 = (_su == 200 and _tu and _adm_a == 200 and _admj.get("role") == "admin"
        and _adm_u == 403 and _adm_n == 401 and _meuj.get("role") == "operator"
        and _aub == {"error": "Access denied — unmapped route requires admin", "statusCode": 403})
(ok if _c16 else bad)(
    f"16. RBAC: /api/admin admin {_adm_a}/operator {_adm_u}/none {_adm_n}; role={_meuj.get('role')}")

# 17. persistent keys — the HS256 secret and Ed25519 identity SEED are stored at rest
#     (0600, yeo-auth.key / yeo-identity.key), so a restart does NOT invalidate issued
#     tokens or rotate the server identity. Capture a token + pubkey, RESTART the
#     server, then assert the pre-restart token still verifies (/api/v1/auth/me 200) and the
#     pubkey is unchanged — proving the keys were reloaded, not regenerated.
_s17, _l17 = req("POST", "/api/v1/auth/login", json.dumps({"password": "changeme"}))
tok_before = json.loads(_l17).get("accessToken", "") if _s17 == 200 else ""
_, _pk17a = req("GET", "/api/pubkey")
pk_before = json.loads(_pk17a).get("pubkey", "")
stop_server(srv)
srv = start_server()  # fresh process — reloads yeo-auth.key + yeo-identity.key
me17, _ = whoami(tok_before)
_, _pk17b = req("GET", "/api/pubkey")
pk_after = json.loads(_pk17b).get("pubkey", "")
_c17 = (tok_before and me17 == 200 and pk_before and pk_before == pk_after)
(ok if _c17 else bad)(
    f"17. persistent keys across restart: pre-restart token valid={me17 == 200}, pubkey stable={pk_before == pk_after}")

# 18. tee → AES-256-GCM key sealing (sy-core's `tee`). The key files hold no key as such: without
#     SY_SEAL_KEY they are sealed under a key that src/tee.cyr publishes, and open with it here. That
#     the content is the right one shows in what it signs.
def unseal(blob, seal_key):
    """What `blob` seals, or b"" when its tag is wrong. The format of src/tee.cyr: HKDF-SHA256 (RFC 5869)
    makes the key, and AES-256-GCM (SP 800-38D) covers [12-byte IV | text | 16-byte tag]. Only AES
    itself is openssl's."""
    extracted = hmac.digest(b"sy-tee-seal-v1", seal_key.encode(), "sha256")
    key = hmac.digest(extracted, b"yeo-cy-test-key-sealing\x01", "sha256")
    def aes_ctr(counter, data):
        return subprocess.run(["openssl", "enc", "-aes-256-ctr", "-K", key.hex(), "-iv", counter.hex()], input=data,
                              stdout=subprocess.PIPE, check=True).stdout
    iv, text, tag = blob[:12], blob[12:-16], blob[-16:]
    h = int.from_bytes(aes_ctr(bytes(16), bytes(16)))
    out = aes_ctr(iv + b"\0\0\0\1", bytes(16) + text)      # the first block masks the tag
    y = 0
    for block in [text[i:i + 16].ljust(16, b"\0") for i in range(0, len(text), 16)] + [(len(text) * 8).to_bytes(16)]:
        x, v, y = y ^ int.from_bytes(block), h, 0
        for bit in range(127, -1, -1):
            if x >> bit & 1: y ^= v
            v = v >> 1 ^ (0xE1 << 120 if v & 1 else 0)
    return out[16:] if (y ^ int.from_bytes(out[:16])).to_bytes(16) == tag else b""

def ed25519_public(seed):
    """The public key of an Ed25519 seed, in hex, by openssl (PKCS#8 in, SubjectPublicKeyInfo out; RFC 8410)."""
    der = bytes.fromhex("302e020100300506032b657004220420") + seed
    return subprocess.run(["openssl", "pkey", "-inform", "DER", "-pubout", "-outform", "DER"], input=der,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout[-32:].hex()

def signed_with(token, key):
    text, _, signature = token.rpartition(".")
    return hmac.digest(key, text.encode(), "sha256") == base64.urlsafe_b64decode(signature + "=")

@scenario
def sealed_files():
    tee = areq("GET", "/api/tee", None)
    check("18. /api/tee says how the key files are sealed", tee,
          (200, {"algorithm": "AES-256-GCM", "sealed": True, "key_source": "dev", "dev_key": True}))
    files = key_files(".")
    signing, seed = unseal(files[AUTH_KEY], DEV_SEAL_KEY), unseal(files[IDENTITY_KEY], DEV_SEAL_KEY)
    check("18. yeo-auth.key and yeo-identity.key open with the development key, and with no other",
          (signed_with(AUTH_TOKEN, signing), ed25519_public(seed), unseal(files[AUTH_KEY], "x" * 32)),
          (True, pk_after, b""))

# 19. RBAC ENFORCEMENT on note mutations (sy-core's auth, applied to the resource). The
#     write endpoints are gated: create/update need brain:write, which an operator holds;
#     DELETE is on no sy-core route, so it needs admin. Reads stay PUBLIC. Verifies the 401 (unauthenticated) vs 403
#     (authenticated-but-unauthorized) split on the actual notes resource — not just the
#     demo /api/admin probe route. This is the full-stack "secured writes" guarantee.
_su19, _ub19 = req("POST", "/api/v1/auth/login", json.dumps({"password": USER_PW}), token=None)
utok = json.loads(_ub19).get("accessToken", "") if _su19 == 200 else ""

_r_pub, _   = req("GET", "/api/notes", token=None)                                    # reads: public
_c_noauth,_ = req("POST", "/api/notes", json.dumps({"body": "nope"}), token=None)     # write w/o token → 401
_sc, _cb    = req("POST", "/api/notes", json.dumps({"body": "rbac-seed"}))            # seed (admin token)
rid = json.loads(_cb).get("id") if _sc == 201 else None
_u_noauth,_ = req("PUT", f"/api/notes/{rid}", json.dumps({"body": "x"}), token=None)  # → 401
_d_noauth,_ = req("DELETE", f"/api/notes/{rid}", token=None)                          # → 401

# An operator session may create/update ...
_u_create, _uc = req("POST", "/api/notes", json.dumps({"body": "by-user"}), token=utok)
uid = json.loads(_uc).get("id") if _u_create == 201 else None
_u_update, _   = req("PUT", f"/api/notes/{uid}", json.dumps({"body": "by-user-2"}), token=utok)
# ... but DELETE is admin-only: a user token is authenticated yet unauthorized → 403.
_u_delete, _ = req("DELETE", f"/api/notes/{uid}", token=utok)
_a_delete, _ = req("DELETE", f"/api/notes/{uid}", token=AUTH_TOKEN)                   # admin → 200

_c19 = (utok and rid and uid and _r_pub == 200
        and _c_noauth == 401 and _u_noauth == 401 and _d_noauth == 401
        and _u_create == 201 and _u_update == 200
        and _u_delete == 403 and _a_delete == 200)
(ok if _c19 else bad)(
    f"19. RBAC writes: public-read {_r_pub}; unauth create/update/delete "
    f"{_c_noauth}/{_u_noauth}/{_d_noauth} (want 401); user create/update {_u_create}/{_u_update} "
    f"(want 201/200); user-delete {_u_delete} (want 403) / admin-delete {_a_delete} (want 200)")

# No sign-in gives the tokens below, so they are signed here, with the server's own key.
@scenario
def other_roles():
    key = unseal(key_files(".")[AUTH_KEY], DEV_SEAL_KEY)
    auditor, viewer = mint(key, role="auditor"), mint(key, role="viewer")
    routes = [("GET", ""), ("GET", "/stats"), ("GET", "/chain/status"), ("POST", "/verify"), ("POST", "/repair"),
              ("POST", "/retention")]
    check("19. an auditor reads and verifies the audit chain, and may not change it",
          [code(method, "/api/v1/audit" + path, auditor, {} if method == "POST" else None) for method, path in routes],
          [200] * 4 + [403] * 2)
    check("19. a viewer may not create or update a note",
          [code("POST", "/api/notes", viewer, {"body": "x"}), code("PUT", f"/api/notes/{rid}", viewer, {"body": "x"})],
          [403] * 2)
    check("19. a token narrower than its role is held to its scope",
          areq("POST", "/api/notes", mint(key, permissions=["brain:read"]), {"body": "x"}),
          (403, {"error": "Outside token permission scope", "statusCode": 403, "resource": "brain", "action": "write"}))

# 20. login admission control. Argon2id makes /api/v1/auth/login cost some 240 ms of CPU, so without a
#     cap a few concurrent attempts would hold all 4 workers. auth.cyr hashes for at most
#     LOGIN_MAX_INFLIGHT=2 of them and answers the rest with 429 before any Argon2 work. Under a burst
#     (a) most attempts are shed 429, (b) at most LOGIN_MAX_INFLIGHT do real work, (c) unrelated traffic
#     stays fast, and (d) a legitimate login succeeds after it.
N20 = 40
r20, lock20 = [], threading.Lock()
def login_burst():
    st, _ = req("POST", "/api/v1/auth/login", json.dumps({"password": "wrong-password"}), token=None, timeout=25)
    with lock20: r20.append(st)
th20 = [threading.Thread(target=login_burst) for _ in range(N20)]
for t in th20: t.start()
time.sleep(0.10)                      # let the burst occupy the pool
t0 = time.time()
h20, _ = req("GET", "/api/health", timeout=25)
h20_ms = (time.time() - t0) * 1000
for t in th20: t.join()
shed = sum(1 for s in r20 if s == 429)
worked = sum(1 for s in r20 if s == 401)   # reached Argon2 and was correctly rejected
st20_ok, _ = req("POST", "/api/v1/auth/login", json.dumps({"password": ADMIN_PW}), token=None)
_c20 = (h20 == 200 and h20_ms < 500 and shed > 0 and worked <= 2 and st20_ok == 200
        and (shed + worked) == N20)
(ok if _c20 else bad)(
    f"20. login admission control: {N20} concurrent -> {shed} shed 429 / {worked} hashed "
    f"(cap 2); /api/health {h20_ms:.0f}ms during burst; "
    f"legit login after -> {st20_ok}")

# Only an attempt that is being hashed counts. One whose password is too short to be hashed never does, and one
# that has its answer does not any more: two clients that each wait for theirs stay within the cap.
clients = [threading.Thread(target=login_burst) for _ in range(2)]
for t in clients: t.start()
time.sleep(0.1)
short20 = code("POST", "/api/v1/auth/login", None, {"password": "short"})
for t in clients: t.join()
check("20. while two passwords are hashed, one too short to be hashed is refused as that", short20, 400)
in_turn = []
def one_after_another():
    for _ in range(15): in_turn.append(code("POST", "/api/v1/auth/login", None, {"password": ADMIN_PW}))
clients = [threading.Thread(target=one_after_another) for _ in range(2)]
for t in clients: t.start()
for t in clients: t.join()
check("20. two clients that sign in 15 times each, one after another, stay within the cap", in_turn, [200] * 30)
stop_server(srv)

# 21. The per-address limit on sign-in and refresh, which share one budget (sy-core's rate_limit.rs). The
#     admission control above bounds a burst; this bounds what one source can spend over time. Every client
#     here is on loopback; how the limiter keeps addresses apart is in tests/auth.tcyr.
LOGIN, REFRESH, LOGOUT, VERIFY = (f"/api/v1/auth/{p}" for p in ("login", "refresh", "logout", "verify"))

def limited(path, n):
    """For each of `n` requests, whether this address had spent its budget. The body is refused before any
    password is hashed, so they cost nothing."""
    body = {"password": "short", "refreshToken": "x"}
    refusal = (429, {"error": "too many sign-in attempts from this address"})
    return [areq("POST", path, None, body) == refusal for _ in range(n)]

@scenario
def sign_in_limit():
    with server(SY_LOGIN_BURST=3, SY_LOGIN_REFILL_MS=60000):          # no refill while this runs
        check("21. an address may sign in or refresh 3 times in all, and other routes have no limit",
              (limited(LOGIN, 1) + limited(REFRESH, 1) + limited(LOGIN, 2) + limited(REFRESH, 1),
               code("GET", "/api/health")), ([False] * 3 + [True] * 2, 200))
    with server(SY_LOGIN_BURST=2, SY_LOGIN_REFILL_MS=800):
        spent = limited(LOGIN, 10)
        time.sleep(0.9)
        check("21. the budget refills: once it is spent, an attempt is possible again after the interval",
              (spent[:2], True in spent, limited(LOGIN, 1)), ([False] * 2, True, [False]))
        # Four connections hold all four workers of a listener, until sandhi gives up on them (main.cyr): on HTTP
        # with nothing sent, on HTTPS with plain HTTP, of which the handshake never becomes complete.
        held = [socket.create_connection((HOST, port), timeout=5) for port in (PORT, HTTPS_PORT) for _ in range(4)]
        for s in held[4:]: s.sendall(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n")
        time.sleep(0.2)
        waits = {}
        def wait_behind(name, ask):
            t0 = time.time()
            waits[name] = (ask("GET", "/api/health", timeout=40)[0], time.time() - t0)
        others = [threading.Thread(target=wait_behind, args=a) for a in (("HTTP", req), ("HTTPS", https_req))]
        for t in others: t.start()
        for t in others: t.join()
        (ok if waits["HTTP"][0] == 200 and 3 < waits["HTTP"][1] < 9 else bad)(
            f"21. behind four clients that send nothing, an answer takes 5 s at most {waits['HTTP']}")
        (ok if waits["HTTPS"][0] == 200 and 8 < waits["HTTPS"][1] < 15 else bad)(
            f"21. behind four that send plain HTTP to the HTTPS port, 10 s {waits['HTTPS']}")
        for s in held: s.close()

# 22. Session lifecycle (sy-core's routes/auth.rs), with the signing secret from the environment, so that
#     this script can sign tokens too.
def race(token, n=8):
    """The status codes of `n` requests that redeem one refresh token, sent at the same moment over
    connections that are already open."""
    body = json.dumps({"refreshToken": token})
    text = (f"POST /api/v1/auth/refresh HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\n\r\n{body}").encode()
    gate, codes = threading.Barrier(n), []
    def one():
        with socket.create_connection((HOST, PORT), timeout=20) as s:
            gate.wait()
            s.sendall(text)
            codes.append(status_of(b"".join(iter(lambda: s.recv(65536), b""))))
    threads = [threading.Thread(target=one) for _ in range(n)]
    for t in threads: t.start()
    for t in threads: t.join()
    return sorted(codes)

secrets = {"SECUREYEOMAN_JWT_SECRET": JWT_SECRET, "SECUREYEOMAN_JWT_SECRET_PREVIOUS": OLD_JWT_SECRET}
admin = mint()

REFRESH_REVOKED = (401, {"error": "Refresh token has been revoked"})

def redeem(token): return areq("POST", REFRESH, None, {"refreshToken": token})
def verify(token, **asked): return areq("POST", VERIFY, admin, {"token": token, **asked})

def refresh_once():
    rounds = [race(mint(type="refresh")) for _ in range(30)]
    check("22a. 8 requests race for each of 30 refresh tokens: one wins", rounds, [[200] + [401] * 7] * 30)
    old = mint(sub="user", role="operator", type="refresh")
    new = redeem(old)[1]["accessToken"]
    check("22a. a redeemed token gives a new session for the same user and role", whoami(new),
          (200, {"userId": "user", "role": "operator", "permissions": [], "authMethod": "Jwt"}))
    check("22a. replayed, it is refused", redeem(old), REFRESH_REVOKED)
    check("22a. an access token does not refresh", redeem(mint()), (401, {"error": "Invalid refresh token"}))
    twice = {"refreshToken": mint(type="refresh"), "refresh_token": mint(type="refresh")}
    bodies = [twice, b'{"refreshToken": "a", "refreshToken": "b"}', [1], b"null", b"5", b"{", b""]
    check("22a. a body that is no object, or names the token twice, is 422; one that is not JSON is 400",
          [code("POST", REFRESH, None, body) for body in bodies], [422] * 5 + [400] * 2)

def verify_route():
    user = mint(sub="user", role="operator")
    st, about = verify(user, resource="brain", action="write")
    claims = token_part(user, 1)
    check("22b. verify answers with the claims, and with `authorized` when asked", (st, about),
          (200, {"valid": True, "sub": "user", "userId": "user", "role": "operator", "permissions": [],
                 "tokenType": "access", "exp": claims["exp"], "iat": claims["iat"], "jti": claims["jti"],
                 "authorized": True}))
    scoped = mint(permissions=["brain:read"])
    check("22b. `authorized` needs both the role and the token's own scope",
          [verify(t, resource=r, action=a)[1].get("authorized") for t, r, a in
           ((user, "auth", "read"), (scoped, "brain", "read"), (scoped, "brain", "write"), (admin, "brain", "write"))],
          [False, True, False, True])
    check("22b. a resource or action of the wrong type is refused",
          [verify(user, resource=5, action="read")[0], verify(user, resource="brain", action=["write"])[0]], [422, 422])
    check("22b. and so is a field given twice",
          [code("POST", VERIFY, admin, json.dumps({"token": user, "action": "read"})[:-1].encode() + more)
           for more in (b', "token": "x"}', b', "action": "x"}', b', "resource": "a", "resource": "b"}')], [422] * 3)
    st, about = verify(user, resource=None, action="read")
    check("22b. null is as if absent", (st, "authorized" in about), (200, False))
    check("22b. a refresh token does not verify", verify(mint(type="refresh")),
          (401, {"valid": False, "error": "Not an access token"}))
    check("22b. verify is not for an operator", areq("POST", VERIFY, user, {"token": user}),
          (403, {"error": "Insufficient permissions", "statusCode": 403, "resource": "auth", "action": "verify",
                 "role": "operator"}))
    # patra cannot look up an id over 255 bytes, so this stands for a fault that only the verified token meets.
    check("22b. a token whose revocation cannot be looked up does not verify", verify(mint(jti="j" * 256)),
          (503, {"valid": False, "error": "Token revocation status is unavailable"}))

# What a logout ends, for good, and what it leaves alone. Each name is also the user's.
def pair(user): return mint(sub=user, role="operator"), mint(sub=user, role="operator", type="refresh")
ended = {"ann": pair("ann"), "bob": pair("bob"), "flo": pair("flo")}
spared = {"another user's refresh token": pair("eve")[1],
          "an access token sent as the refresh token": pair("cat")[0],
          "a refresh token in a body that is not declared as JSON": pair("dan")[1]}

def logout():
    foreign, access, plain = spared.values()
    got = [areq("POST", LOGOUT, ended["ann"][0], {"refreshToken": ended["ann"][1]}),
           areq("POST", LOGOUT, ended["bob"][0], {"refresh_token": ended["bob"][1]}),
           areq("POST", LOGOUT, ended["flo"][0],
                b'{"x": 1, "refreshToken": "%s", "x": 2}' % ended["flo"][1].encode()),
           areq("POST", LOGOUT, pair("ann")[0], {"refreshToken": foreign}),
           areq("POST", LOGOUT, pair("cat")[0], {"refreshToken": access}),
           areq("POST", LOGOUT, pair("dan")[0], {"refreshToken": plain}, media="text/plain")]
    check("22c. logout answers 204, whatever its body holds", got, [(204, "")] * 6)
    # patra cannot store an id over 255 bytes, so this stands for a fault that only the refresh token meets.
    check("22c. a logout that cannot end the refresh token says so",
          areq("POST", LOGOUT, mint(), {"refreshToken": mint(type="refresh", jti="j" * 256)}),
          (503, {"error": "Logout failed: the revocation could not be saved"}))

def remember_me():
    st, session = areq("POST", LOGIN, None, {"password": USER_PW, "rememberMe": True})
    claims = token_part(session["refreshToken"], 1)
    check("22d. remember me: an hour's access token and a 30-day refresh token",
          (st, session["expiresIn"], claims["exp"] - claims["iat"], claims["type"], claims["permissions"]),
          (200, 3600, 30 * 86400, "refresh", []))
    check("22d. rememberMe must be a boolean",
          code("POST", LOGIN, None, {"password": USER_PW, "rememberMe": "yes"}), 422)
    twice = [b'"password": "x"', b'"rememberMe": true, "rememberMe": true', b'"rememberMe": true, "remember_me": true']
    check("22d. a field given twice is refused, whichever way it is spelled",
          [code("POST", LOGIN, None, b'{"password": "x", ' + more + b"}") for more in twice], [422] * 3)

def after_restart():
    for who, (access, token) in ended.items():
        check(f"22c. after a restart both tokens of {who}'s session are still refused",
              (whoami(access), verify(access), redeem(token)),
              ((401, {"error": "Token has been revoked", "statusCode": 401}),
               (401, {"valid": False, "error": "Token has been revoked"}), REFRESH_REVOKED))
    foreign, access, plain = spared.values()
    check("22c. and these live on: " + ", ".join(spared),
          (redeem(foreign)[0], whoami(access)[0], redeem(plain)[0]), (200, 200, 200))

# 24. What an answer carries. A browser sends any other media type than JSON across origins without asking,
#     so 415 (axum's rule for its Json extractor) keeps other sites' pages from signing in.
def media_types():
    bodies = {LOGIN: {"password": "short"}, REFRESH: {"refreshToken": "x"}, VERIFY: {"token": admin},
              "/api/v1/audit/retention": {}, "/api/v1/security/dlp/classify": {"text": "x"},
              "/api/v1/security/dlp/scan": {"content": "x"}}
    other = ("text/plain", "application/x-www-form-urlencoded", "text/json", None)
    got = {(path, media): code("POST", path, admin, body, media=media)
           for path, body in bodies.items() for media in other}
    check("24. a body that is not declared as JSON is refused", got, dict.fromkeys(got, 415))
    check("24. JSON may be declared with a parameter, in capitals, or as a +json type",
          [code("POST", VERIFY, admin, {"token": admin}, media=media) for media in
           ("application/json; charset=utf-8", "Application/JSON", "application/vnd.api+json")], [200] * 3)

def body_limit():
    # sy-core's middleware/body_limit.rs: 16 KB on /api/v1/auth, counted in bytes of the body.
    body = json.dumps({"password": "short", "refreshToken": "x", "token": admin}).encode()
    refusal = {"error": "Payload too large", "statusCode": 413, "maxBytes": 16384, "receivedBytes": 16385}
    for path, fits in ((LOGIN, 400), (REFRESH, 401), (LOGOUT, 204), (VERIFY, 200)):
        check(f"24. {path} takes a body of 16384 bytes and no more",
              (code("POST", path, mint(), body.ljust(16384)), areq("POST", path, mint(), body.ljust(16385))),
              (fits, (413, refusal)))

def answer_headers():
    asked = [(200, "GET", "/"), (200, "GET", "/app.js"), (200, "GET", "/api/notes"), (200, "GET", "/api/hwinfo"),
             (200, "GET", "/api/v1/auth/me", admin), (400, "POST", LOGIN, None, {"password": "short"}),
             (401, "GET", "/api/v1/auth/me"), (403, "GET", "/api/admin", mint(role="viewer")),
             (404, "GET", "/api/notes/999999"), (413, "POST", REFRESH, None, b" " * 16385),
             (415, "POST", LOGIN, None, b"{}", "text/plain"),
             (204, "POST", LOGOUT, mint()), (404, "GET", "/nowhere"), (405, "PATCH", "/api/notes")]
    answers = [call(*request, Origin="https://elsewhere.example") for _, *request in asked]
    check("24. no answer lets another origin read it",
          [(st, headers["Access-Control-Allow-Origin"]) for st, _, headers in answers],
          [(want, None) for want, *_ in asked])
    check("24. every answer with a body forbids framing and guessing its type",
          {(headers["X-Content-Type-Options"], headers["X-Frame-Options"]) for _, body, headers in answers if body},
          {("nosniff", "DENY")})
    check("24. JSON is declared as JSON, so that no browser runs a note as a page",
          {headers["Content-Type"].split(";")[0] for _, body, headers in answers if not isinstance(body, str)},
          {"application/json"})

# 25. The secrets from the environment. A weak one is not used, and the server says so.
def strong_secrets():
    session = areq("POST", LOGIN, None, {"password": ADMIN_PW})[1]
    check("25. new tokens are signed with the current secret",
          signed_with(session["accessToken"], JWT_SECRET.encode()), True)
    check("25. tokens of the current and the previous secret are good, those of another are not",
          [whoami(mint(key))[0] for key in (JWT_SECRET, OLD_JWT_SECRET, "a-secret-this-server-was-never-given")],
          [200, 200, 401])

def derived_audit_key(jwt_secret):
    """The audit chain's key when SECUREYEOMAN_SIGNING_KEY gives none (sy-core's audit/mod.rs, from_env)."""
    return hmac.digest(jwt_secret, b"secureyeoman/audit-chain/v1", "sha256").hex()

session_dir = server_dir()
with server(cwd=session_dir, **secrets):
    for run in (refresh_once, verify_route, logout, remember_me, media_types, body_limit, answer_headers,
                strong_secrets):
        scenario(run)
with server(cwd=session_dir, **secrets):
    scenario(after_restart)

@scenario
def weak_secrets():
    short, placeholder, signing = "j" * 31, "dev-jwt-secret-change-in-production!!", "a" * 31
    d = server_dir()
    with server(cwd=d, SECUREYEOMAN_JWT_SECRET=short, SECUREYEOMAN_JWT_SECRET_PREVIOUS=placeholder,
                SECUREYEOMAN_SIGNING_KEY=signing) as p:
        check("25. a secret of 31 bytes and the published placeholder sign nothing",
              [whoami(mint(key))[0] for key in (short, placeholder)], [401, 401])
        generated = unseal(key_files(d)[AUTH_KEY] or bytes(60), DEV_SEAL_KEY)
        check("25. a generated secret, kept in yeo-auth.key, does", whoami(mint(generated))[0], 200)
        token = mint(generated)
        code("POST", "/api/notes", token, {"body": "x"})
        chain = chain_entries(token)
        check("25. nor does a signing key of 31 bytes: the chain verifies under the key derived from the JWT secret",
              (len(chain), recompute(chain, key=derived_audit_key(generated))), (1, None))
        check("25. each of the three is reported, and that without SY_SEAL_KEY the seal key is a published one",
              [printed(p, "warning: " + text) for text in ("SECUREYEOMAN_JWT_SECRET is ", "SY_SEAL_KEY unset",
               "SECUREYEOMAN_JWT_SECRET_PREVIOUS is ", "SECUREYEOMAN_SIGNING_KEY is ")], [True] * 4)

# 26. The key files under an operator's SY_SEAL_KEY, of the shortest length allowed. 27. What the server
#     refuses to start with. A key file it cannot open must survive: a new signing key would end every
#     session, and a new identity would disown every signed audit head.
SEAL_KEY = "0123456789abcdef" * 2

def openssl_key(*options):
    return subprocess.run(["openssl", "genpkey", *options], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=True).stdout

def ec(curve): return "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:" + curve
RSA = "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"
TLS_KINDS = {"P-256": ec("P-256"), "P-384": ec("P-384"), "Ed25519": ("-algorithm", "ed25519")}

def openssl_convert(data, *command):
    """What openssl makes of a key given on its standard input."""
    return subprocess.run(["openssl", *command], input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          check=True).stdout

def self_signed(key):
    """A certificate for localhost with `key`, as gen-certs.sh makes one."""
    return openssl_convert(key, "req", "-x509", "-key", "/dev/stdin", "-days", "2", "-subj", "/CN=localhost",
                           "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1")

@scenario
def tls_keys():
    pairs = {}
    for name, kind in TLS_KINDS.items():
        key = openssl_key(*kind)
        pairs[name] = {"cert.pem": self_signed(key), "key.pem": key}
    # `openssl pkcs12` puts such lines before a key; and older tools write an EC key in a form of its own.
    p256 = pairs["P-256"]
    pairs["P-256 after a description"] = p256 | {"key.pem": b"Bag Attributes: <none>\n" + p256["key.pem"]}
    pairs["P-256 as SEC1"] = p256 | {"key.pem": openssl_convert(p256["key.pem"], "ec")}
    made = tempfile.mkdtemp(dir=_WORK.name)
    shutil.copy("gen-certs.sh", made)
    subprocess.run([os.path.join(made, "gen-certs.sh")], check=True, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL)
    with open(os.path.join(made, "cert.pem"), "rb") as c, open(os.path.join(made, "key.pem"), "rb") as k:
        pairs["gen-certs.sh"] = {"cert.pem": c.read(), "key.pem": k.read()}
    got = {}
    for name, files in pairs.items():
        d = server_dir(files=files)
        with server(cwd=d):
            got[name] = [tls_agreed(v, cert=os.path.join(d, "cert.pem"))[0]
                         for v in (ssl.TLSVersion.TLSv1_3, ssl.TLSVersion.TLSv1_2)]
    check("27. it serves TLS 1.3 and 1.2 with a P-256, P-384 or Ed25519 key, and with what gen-certs.sh makes", got,
          dict.fromkeys(pairs, ["TLSv1.3", "TLSv1.2"]))
    made_key = openssl_convert(pairs["gen-certs.sh"]["key.pem"], "pkey", "-noout", "-text")
    check("27. and that is a P-256 key: Chromium and Firefox take no Ed25519 certificate", b"P-256" in made_key, True)

@scenario
def seal_key():
    d, sealed = server_dir(), {"SY_SEAL_KEY": SEAL_KEY}
    paths = [os.path.join(d, f) for f in (AUTH_KEY, IDENTITY_KEY)]
    def modes(): return [oct(os.stat(p).st_mode & 0o777) for p in paths]
    with server(cwd=d, SECUREYEOMAN_SIGNING_KEY=None, **sealed) as p:
        check("26. /api/tee: sealed under the operator's key", areq("GET", "/api/tee", None),
              (200, {"algorithm": "AES-256-GCM", "sealed": True, "key_source": "env", "dev_key": False}))
        files = key_files(d)
        signing, seed = unseal(files[AUTH_KEY], SEAL_KEY), unseal(files[IDENTITY_KEY], SEAL_KEY)
        public = areq("GET", "/api/pubkey", None)[1]["pubkey"]
        token = areq("POST", LOGIN, None, {"password": ADMIN_PW})[1]["accessToken"]
        check("26. the key files open with it, and not with the development key",
              (signed_with(token, signing), ed25519_public(seed), [unseal(b, DEV_SEAL_KEY) for b in files.values()]),
              (True, public, [b"", b""]))
        check("26. they are the owner's only, and each has an IV of its own",
              (modes(), files[AUTH_KEY][:12] != files[IDENTITY_KEY][:12]), (["0o600"] * 2, True))
        chain = chain_entries(token)
        check("26. without SECUREYEOMAN_SIGNING_KEY the chain's key is derived, and the server says so",
              (len(chain), recompute(chain, key=derived_audit_key(signing)),
               printed(p, "SECUREYEOMAN_SIGNING_KEY is not set")), (1, None, True))

    auth_file, identity = files[AUTH_KEY], files[IDENTITY_KEY]
    flipped = bytes([auth_file[0] ^ 1]) + auth_file[1:]
    no_key = b"-----BEGIN PRIVATE KEY-----\nbm9uZQ==\n-----END PRIVATE KEY-----\n"
    rsa, p521 = openssl_key(*RSA), openssl_key(*ec("P-521"))
    locked = openssl_key(*ec("P-256"), "-aes256", "-pass", "pass:word")
    others = {name: {"cert.pem": self_signed(openssl_key(*kind)), "key.pem": openssl_key(*kind)}
              for name, kind in TLS_KINDS.items()}
    mixed = {"cert.pem": self_signed(openssl_key(*ec("P-256"))), "key.pem": openssl_key(*ec("P-384"))}
    with open("cert.pem", "rb") as f: cert = f.read()
    blank = tempfile.mkdtemp(dir=_WORK.name)
    shutil.copy("web/index.html", blank)
    open(os.path.join(blank, "app.js"), "w").close()
    unopened, cannot_use = "this key file cannot be unsealed", "key.pem must be a P-256, P-384 or Ed25519 key"
    no_pair = "key.pem is not the key of cert.pem"
    no_file = "missing or empty; ./gen-certs.sh makes cert.pem and key.pem: "
    one_cert, no_page = "cert.pem must hold exactly one certificate", "this frontend file is missing or empty"
    damaged = b"-----BEGIN CERTIFICATE-----\nbm9uZQ==\n-----END CERTIFICATE-----\n"
    cases = [("another SY_SEAL_KEY", {}, {"SY_SEAL_KEY": SEAL_KEY[:-1] + "e"}, unopened),
             ("no SY_SEAL_KEY, for files sealed under one", {}, {"SY_SEAL_KEY": None}, unopened),
             ("an SY_SEAL_KEY of 31 bytes", {}, {"SY_SEAL_KEY": SEAL_KEY[:-1]}, "SY_SEAL_KEY must be at least 32"),
             ("an identity file cut short", {IDENTITY_KEY: identity[:-1]}, sealed, unopened),
             ("a signing key file with a byte more", {AUTH_KEY: auth_file + b"\0"}, sealed, unopened),
             ("a signing key file with one bit changed", {AUTH_KEY: flipped}, sealed, unopened),
             ("an empty identity file", {IDENTITY_KEY: b""}, sealed, unopened),
             ("a directory as the identity file", {IDENTITY_KEY: "."}, sealed, "cannot read the key file yeo-identity"),
             ("a key file it cannot create", {AUTH_KEY: "nowhere/to/go"}, sealed, "cannot write the key file yeo-auth"),
             ("a key.pem that is no key", {"key.pem": no_key}, sealed, cannot_use),
             ("an RSA key.pem", {"key.pem": rsa}, sealed, cannot_use),
             ("a P-521 key.pem", {"key.pem": p521}, sealed, cannot_use),
             ("a key.pem under a password", {"key.pem": locked}, sealed, cannot_use),
             *((f"the {name} key.pem of another certificate", f, sealed, no_pair) for name, f in others.items()),
             ("a P-384 key.pem beside a P-256 certificate", mixed, sealed, no_pair),
             ("no key.pem", {"key.pem": None}, sealed, no_file + "key.pem"),
             ("an empty cert.pem", {"cert.pem": b""}, sealed, no_file + "cert.pem"),
             ("a directory as key.pem", {"key.pem": "."}, sealed, "error: cannot read key.pem"),
             ("a cert.pem that is no certificate", {"cert.pem": b"none\n"}, sealed, one_cert),
             ("a damaged cert.pem", {"cert.pem": damaged}, sealed, "the certificate in cert.pem cannot be read"),
             ("a cert.pem of two certificates", {"cert.pem": cert + cert}, sealed, one_cert),
             ("no frontend", {"web": None}, sealed, no_page), ("an empty app.js", {"web": blank}, sealed, no_page)]
    wrong = refusals([(name, server_dir(like=d, files=files), env, message) for name, files, env, message in cases])
    for name, *_ in cases: check(f"27. the server does not start with {name}", wrong.get(name), None)

    os.chmod(paths[0], 0o644)
    with server(cwd=d, **sealed):
        check("26. after all that, the right key gives the same identity and the old token still works",
              (areq("GET", "/api/pubkey", None)[1]["pubkey"], whoami(token)[0], key_files(d) == files),
              (public, 200, True))
        check("26. a key file others could read is made private again", modes(), ["0o600"] * 2)

# 28. Both listeners are on loopback only, sy-core's default; and one that cannot listen ends the process,
#     so that the other is not left alone.
@scenario
def listeners():
    d = server_dir()
    with server(cwd=d) as p:
        own = {os.readlink(f"/proc/{p.pid}/fd/{fd}") for fd in os.listdir(f"/proc/{p.pid}/fd")}
        found = []
        for table in ("/proc/net/tcp", "/proc/net/tcp6"):
            if not os.path.exists(table): continue
            with open(table) as f: rows = [line.split() for line in f][1:]
            for row in rows:
                address, port = row[1].split(":")
                if row[3] == "0A" and f"socket:[{row[9]}]" in own: found.append((address, int(port, 16)))
        loopback = f"{int.from_bytes(socket.inet_aton('127.0.0.1'), sys.byteorder):08X}"
        check("28. it listens on 127.0.0.1 alone, by the kernel's table", sorted(found),
              [(loopback, PORT), (loopback, HTTPS_PORT)])
        reached = {}
        for port in (PORT, HTTPS_PORT):
            with socket.socket() as s: reached[port] = s.connect_ex(("127.0.0.2", port)) == 0
        check("28. and does not answer on another address of this machine", reached, {PORT: False, HTTPS_PORT: False})
    for port, name in ((PORT, "HTTP on 127.0.0.1:8080"), (HTTPS_PORT, "HTTPS on 127.0.0.1:8443")):
        with socket.socket() as holder:
            holder.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            holder.bind((HOST, port))
            holder.listen()
            check(f"28. with port {port} taken the server ends and says so",
                  refusals([("taken", d, {}, f"error: cannot serve {name}")]), {})

# 29. Faults. RLIMIT_FSIZE 0 makes every write to a file fail with EFBIG, as a full disk does with ENOSPC;
#     the signal that comes with it is ignored here, which Python passes on to the server when it is told not
#     to restore signals. The second fault cuts the database to nothing.
@scenario
def faults():
    d = server_dir()
    with server(cwd=d, restore_signals=False, **secrets) as p:
        gone, kept = mint(sub="user", role="operator"), mint(sub="user", role="operator")
        token = mint(sub="user", role="operator", type="refresh")
        code("POST", LOGOUT, gone)
        body = "a note on a page of its own"
        note = areq("POST", "/api/notes", admin, {"body": body})[1]["id"]
        _, no_limit = resource.prlimit(p.pid, resource.RLIMIT_FSIZE)
        resource.prlimit(p.pid, resource.RLIMIT_FSIZE, (0, no_limit))
        check("29. full disk: a logout that cannot be saved is 503, and the token still works",
              (areq("POST", LOGOUT, kept, {}), whoami(kept)[0]),
              ((503, {"error": "Logout failed: the revocation could not be saved"}), 200))
        check("29. full disk: a refresh is refused, and to create, update or delete a note is 500",
              (redeem(token)[0], [code("POST", "/api/notes", admin, {"body": "y"}),
               code("PUT", f"/api/notes/{note}", admin, {"body": "y"}), code("DELETE", f"/api/notes/{note}", admin)]),
              (401, [500] * 3))
        check("29. full disk: the server says what it could not save", [printed(p, "error: " + text) for text in
              ("could not persist a token revocation", "audit event not recorded: auth_success",
               "a change to the notes could not be stored")], [True] * 3)
        resource.prlimit(p.pid, resource.RLIMIT_FSIZE, (no_limit, no_limit))
        check("29. with room again the refresh token was not spent, and the logout ends the session",
              (redeem(token)[0], code("POST", LOGOUT, kept), whoami(kept)[0]), (200, 204, 401))
        check("29. and the audit chain verifies", areq("POST", "/api/v1/audit/verify", admin)[1].get("valid"), True)

        with open(os.path.join(d, DB), "r+b") as f:
            f.seek(f.read().index(body.encode()) // 4096 * 4096)      # the page's type; 0 is a free page
            f.write(bytes(4))
        check("29. a note that cannot be read is 500, not blank, alone and in the list",
              ([code("GET", path) for path in ("/api/notes", f"/api/notes/{note}")],
               printed(p, "error: the notes could not be read")), ([500, 500], True))

        os.truncate(os.path.join(d, DB), 0)
        # Several times each, as every worker has its own handle on the file.
        check("29. no database: a token that was logged out is 503, not let in, by /me and by verify",
              [whoami(gone) for _ in range(8)] + [verify(gone) for _ in range(8)],
              [(503, {"error": "Token revocation status is unavailable", "statusCode": 503})] * 16)
        check("29. no database: a refresh is refused", redeem(mint(type="refresh")), REFRESH_REVOKED)
        check("29. no database: notes and the audit summary are 500, not empty",
              [code("GET", path) for path in ("/api/notes", "/api/notes/1", "/api/audit")], [500] * 3)
        check("29. no database: the server prints both faults", [printed(p, "error: " + text) for text in
              ("token revocation lookup failed", "audit query failed")], [True, True])

    d = server_dir()
    with server(cwd=d): pass                     # leaves a database to start with
    for f in key_files(d): os.remove(os.path.join(d, f))
    soft, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, hard))              # which the server inherits
    try: wrong = refusals([("full disk", d, {"restore_signals": False}, "cannot write the key file")])
    finally: resource.setrlimit(resource.RLIMIT_FSIZE, (soft, hard))
    check("29. full disk: a server that cannot keep its new keys does not start, and leaves no key file", wrong, {})

# ── summary ──
print(f"\n=== {len(passes)} passed, {len(fails)} failed ===")
for n, why in fails: print(f"  FAILED: {n} {why}")
sys.exit(1 if fails else 0)

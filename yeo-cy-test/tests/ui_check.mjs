// Headless full-stack UI integration check.
//
// Loads the REAL cyrius-emitted web/app.js into a minimal DOM + fetch shim
// pointed at a running build/yeo-cy-test, then DRIVES the rendered dashboard
// (list / add / open detail / edit / delete, sign-in, renewal and sign-out) and
// asserts both the rendered DOM and the backend agree. Proves the whole stack
// comes together:
//   web/app.tsx --(cyrius --target=js)--> web/app.js --> browser JS
//   --> fetch --> sandhi router --> patra --> JSON --> JSX render.
//
// Run from the project root (after ./build.sh):  node tests/ui_check.mjs
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";

const BASE = "http://127.0.0.1:8080";
const pass = [], fail = [];
const ok = (n) => { pass.push(n); console.log(`  \x1b[32mPASS\x1b[0m ${n}`); };
const bad = (n, why = "") => { fail.push([n, why]); console.log(`  \x1b[31mFAIL\x1b[0m ${n}  ${why}`); };
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

// ── minimal DOM shim (covers exactly what the h() runtime + app use) ──
// As in a browser, a node has one parent, taking the focused field out of its parent ends the focus (and an
// input method's unfinished word) while moveBefore keeps it, an <input> drops line breaks, and a <textarea>
// keeps them as \n.
let focused = null;
let interrupted = 0; // how often a focus ended that way
function mkEl(tag) {
  let value = "";
  return {
    tag, nodeType: 1, className: "", parent: null,
    attrs: {}, children: [], listeners: {},
    get value() { return value; },
    set value(v) { value = tag === "input" ? v.replace(/[\r\n]/g, "") : v.replace(/\r\n?/g, "\n"); },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
    addEventListener(ev, fn) { this.listeners[ev] = fn; },
    append(...xs) {
      for (const x of xs) {
        if (x.nodeType) { detach(x); x.parent = this; } // else a text
        this.children.push(x);
      }
    },
    replaceChildren(...xs) {
      for (const x of [...this.children]) detach(x);
      this.children = [];
      this.append(...xs);
    },
    get parentNode() { return this.parent; },
    get firstChild() { return this.children[0]; },
    insertBefore(x, next) {
      detach(x);
      this.children.splice(this.children.indexOf(next), 0, x);
      x.parent = this;
    },
    moveBefore(x, next) {
      const kept = focused;
      const before = interrupted;
      this.insertBefore(x, next);
      focused = kept;
      interrupted = before;
    },
    remove() { detach(this); },
    querySelector(tags) { return findAll(this, (n) => n !== this && tags.split(", ").includes(n.tag))[0] || null; },
    focus() { if (findAll(appEl, (n) => n === this).length) focused = this; },
  };
}
function detach(x) {
  if (!x.parent) return;
  if (findAll(x, (n) => n === focused).length) {
    focused = null;
    interrupted++;
  }
  x.parent.children.splice(x.parent.children.indexOf(x), 1);
  x.parent = null;
}
const appEl = mkEl("div"); appEl.attrs.id = "app";
function findById(n, id) {
  if (!n || n.nodeType !== 1) return null;
  if (n.attrs && n.attrs.id === id) return n;
  for (const c of n.children) { const r = findById(c, id); if (r) return r; }
  return null;
}
const documentShim = {
  createElement: mkEl, getElementById: (id) => findById(appEl, id), get activeElement() { return focused; },
};
const windowShim = {
  listeners: {}, addEventListener(ev, fn, first) { this.listeners[first ? `${ev} first` : ev] = fn; },
  scrollY: 0, scrollTo(x, y) { this.scrollY = y; },
};
const visited = ["#/"]; // the tab's history, which nothing here goes back in
const locationShim = {
  get hash() { return visited.at(-1); },
  set hash(v) {
    if (v === this.hash) return; // as in a browser: no hashchange for the address already open
    visited.push(v);
    setTimeout(() => windowShim.listeners.hashchange()); // later, as in a browser
  },
};
const historyShim = { replaceState(state, unused, v) { visited[visited.length - 1] = v; } };

// ── the page's requests ──
// `calls` lists what the page sent, as "METHOD path status" (status 0: no answer); `session` is the
// last token pair it was given, `pairs` all of them. A scenario may answer a request itself, delay it, or
// throw, in onFetch; when that returns nothing the request goes to the server.
let calls = [];
let session = null;
let pairs = [];
let onFetch = null;
let busy = 0;
const fetchShim = async (url, init = {}) => {
  const name = `${init.method || "GET"} ${url}`;
  let status = 0;
  busy++;
  try {
    let res = onFetch && await onFetch(name, () => fetch(BASE + url, init));
    if (!res) {
      res = await fetch(BASE + url, init);
      const body = await res.text(); // read here, so that idle() covers it
      if (res.ok && /auth\/(login|refresh)$/.test(url)) pairs.push(session = JSON.parse(body));
      res = new Response(body || null, { status: res.status });
    }
    status = res.status;
    return res;
  } finally {
    calls.push(`${name} ${status}`);
    busy--;
  }
};
const isRefresh = (name) => name === "POST /api/v1/auth/refresh";
const isLogout = (name) => name === "POST /api/v1/auth/logout";
const isRenewed = (call) => call === "POST /api/v1/auth/refresh 200";
const answer = (matches, make) => { onFetch = (name) => (matches(name) ? make() : null); };
const noNetwork = () => { throw new TypeError("Failed to fetch"); };
const http = (status) => () => new Response("{}", { status });
const sent = (method) => calls.filter((c) => c.startsWith(method)).join(", ");

// Resolves once the page has no request under way and has handled the answers.
async function idle() {
  const t0 = Date.now();
  for (let quiet = 0; quiet < 3; quiet = busy ? 0 : quiet + 1) {
    if (Date.now() - t0 > 20000) throw new Error("the page is still waiting for the server");
    await tick(5);
  }
}

// Holds back the next request called `name` until the returned function is called; idle() does not
// wait for it. `make` answers it in place of the server. With `answered` it is the server's answer that is held
// back.
function hold(name, make = null, answered = false) {
  let release;
  const gate = new Promise((r) => { release = r; });
  onFetch = async (sent, send) => {
    if (sent !== name) return null;
    onFetch = null;
    const res = answered ? await send() : null;
    busy--;
    await gate;
    busy++;
    return res || (make && make());
  };
  return release;
}

// ── tree query helpers ──
function text(n) {
  if (typeof n === "string") return n;
  if (!n || !n.children) return "";
  return n.children.map(text).join("");
}
function findAll(n, pred, acc = []) {
  if (n && n.nodeType === 1) {
    if (pred(n)) acc.push(n);
    for (const c of n.children) findAll(c, pred, acc);
  }
  return acc;
}
const byClass = (root, cls) => findAll(root, (n) => (n.className || "").split(" ").indexOf(cls) >= 0);
const byTag = (root, tag) => findAll(root, (n) => n.tag === tag);
const fire = (el, ev, event) => (el && el.listeners[ev] ? el.listeners[ev](event) : undefined);

// ── what a user does and sees ──
const heading = () => text(byTag(appEl, "h1")[0]);
const errorText = () => byClass(appEl, "err").map(text).join(" | ");
const unsent = () => byClass(appEl, "unsent").map(text).join(" | ");
const discard = () => byClass(appEl, "discard").forEach((el) => press(el));
const sessionTab = () => text(byClass(appEl, "session")[0]);
const signInTab = () => byTag(byTag(appEl, "nav")[0], "a").some((a) => text(a) === "Sign in");
const listed = (body) => byClass(appEl, "body").some((a) => text(a) === body);
const rowOf = (body) => byClass(appEl, "note").find((li) => text(byClass(li, "body")[0]) === body);
const field = (id) => documentShim.getElementById(id) || { value: null };
const type = (id, value) => { const el = documentShim.getElementById(id); if (el) { el.focus(); el.value = value; } };
const typingIn = (id) => focused !== null && focused === documentShim.getElementById(id);
const go = async (address) => { locationShim.hash = address; await idle(); };
// The window hears a click before the browser follows the link.
async function clickTab(label) {
  const href = byTag(byTag(appEl, "nav")[0], "a").find((a) => text(a) === label).attrs.href;
  fire(windowShim, "click", { target: { hash: href } });
  await go(href);
}
// `nth`: 2 for the second click of a double click. The window's capturing listener hears it first.
function press(el, nth = 1) {
  let stopped = false;
  const event = { detail: nth, preventDefault() {}, stopPropagation() { stopped = true; } };
  fire(windowShim, "click first", event);
  return stopped ? undefined : fire(el, "click", event);
}
const del = (root) => byClass(root, "del")[0];
// A form is sent with its button. The browser sends it itself, which reloads the page, unless the handler
// prevents it at once.
const submitted = new Set();
const reloaded = new Set();
function submit(cls) {
  let prevented = false;
  const form = byClass(appEl, cls)[0];
  if (!form || !byTag(form, "button").length) return undefined;
  const done = fire(form, "submit", { preventDefault() { prevented = true; } });
  if (done) submitted.add(cls);
  if (done && !prevented) reloaded.add(cls);
  return done;
}
async function signIn(password) {
  await go("#/login");
  type("pw", password);
  await submit("loginform");
  await idle();
}
async function addNote(body) {
  await go("#/notes");
  type("b", body);
  await submit("addform");
  await idle();
}

// ── the server, asked directly ──
const post = (path, body, bearer) => fetch(BASE + path, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: "Bearer " + bearer } : {}) },
  body: JSON.stringify(body),
});
const redeem = async (pair) => (await post("/api/v1/auth/refresh", { refreshToken: pair.refreshToken })).status;
const me = async (pair) =>
  (await fetch(`${BASE}/api/v1/auth/me`, { headers: { Authorization: "Bearer " + pair.accessToken } })).status;
const storedNote = async (id) => (await (await fetch(`${BASE}/api/notes/${id}`)).json()).body;
const storedNotes = async () => (await fetch(`${BASE}/api/notes`)).json();
const newNote = async (body) => (await (await post("/api/notes", { body }, session.accessToken)).json()).id;
const refused = async (pair) => `${await me(pair)} ${await redeem(pair)}` === "401 401";
// Ends the page's access token alone. The server answers it with 401 from here on, as it does once the
// token's 15 minutes are over, and the refresh token still works.
const expire = () => post("/api/v1/auth/logout", {}, session.accessToken);

async function waitReady(t = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < t) {
    try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return true; } catch {}
    await tick(50);
  }
  return false;
}

// A listener already on :8080/:8443 means a stale server from an earlier run; testing it
// instead of the one spawned below would pass or fail for the wrong reasons.
const portInUse = (port) => new Promise((resolve) => {
  const s = createConnection({ host: "127.0.0.1", port });
  s.once("connect", () => { s.destroy(); resolve(true); });
  s.once("error", () => resolve(false));
});

// ── run ──
for (const port of [8080, 8443]) {
  if (await portInUse(port)) {
    console.error(`port ${port} already in use — a stale yeo-cy-test from an earlier run? (pkill -x yeo-cy-test)`);
    process.exit(1);
  }
}
// Sign-ins and renewals share a limit of 5 a minute, which this run would exceed.
const srv = spawn("./build/yeo-cy-test", { stdio: "ignore", env: { ...process.env, SY_LOGIN_BURST: "1000" } });
// Never outlive the harness, whatever path ends it (kill() is synchronous, so safe in 'exit').
process.on("exit", () => { if (srv.exitCode === null && srv.signalCode === null) srv.kill(); });
let code = 1;
try {
  if (!await waitReady()) throw new Error("server not ready on :8080");

  // install shims and load the REAL emitted bundle
  const src = readFileSync("web/app.js", "utf8");
  // eslint-disable-next-line no-new-func
  new Function("document", "window", "location", "history", "fetch", src)(
    documentShim, windowShim, locationShim, historyShim, fetchShim);
  await idle(); // initial route() (home) settles

  const marker = "ui-" + Math.floor(Date.now() / 1000) + "-" + Math.floor(Math.random() * 1e6);

  // 1. #/notes BEFORE sign-in: the list (a public read) renders, but WRITING is gated —
  //    the add form is absent and a sign-in prompt shows instead (reads public / writes auth).
  await go("#/notes");
  const preAdd = byClass(appEl, "addform")[0];
  const preHint = text(byClass(appEl, "signin-hint")[0]);
  (!preAdd && preHint === "Sign in to add notes" ? ok : bad)(
    "1. #/notes public read renders; add form gated behind sign-in", preHint);

  // 2. sign in as admin via the login FORM (POST /api/v1/auth/login; role via /me),
  //    driving the real auth UI, not a seeded token.
  await signIn("changeme");
  (sessionTab() === "admin · sign out" && locationShim.hash === "#/notes" ? ok : bad)(
    "2. sign in (admin) via form -> session established (role shown)", sessionTab());

  // 3. now the add form is present (the authenticated write surface appeared)
  const addForm = byClass(appEl, "addform")[0];
  (addForm ? ok : bad)("3. add form present once authenticated");

  // 4. add a note through the form -> appears in the list (authenticated POST + re-render)
  await addNote(marker);
  const rowA = byClass(appEl, "body").find((a) => text(a) === marker);
  (rowA ? ok : bad)(`4. add note via form -> rendered in list (POST authed) [${marker}]`);
  const newId = rowA ? parseInt((rowA.attrs.href || "").slice(8), 10) : -1;
  (newId > 0 ? ok : bad)(`4b. rendered note links to #/notes/${newId} (id from POST echo)`);

  // 5. open the detail route -> GET /api/notes/:id, edit form prefilled
  await go(`#/notes/${newId}`);
  const editInput = documentShim.getElementById("edit");
  (editInput && editInput.value === marker ? ok : bad)("5. #/notes/:id detail loads (GET by id), edit prefilled");
  (heading() === `Note #${newId}` ? ok : bad)("5b. detail shows Note #id");

  // 6. edit via the detail form -> PUT, list shows the new body
  const edited = marker + "-edited";
  type("edit", edited);
  await submit("editform");
  await idle(); // onSave PUTs then opens #/notes
  (listed(edited) ? ok : bad)("6. edit via detail form -> updated body in list (PUT authed)");
  // cross-check the backend actually holds the edit
  (await storedNote(newId) === edited ? ok : bad)("6b. backend reflects the edit (UI<->patra agree)");

  // 7. delete via the row button (admin control) -> DELETE, gone from list + backend
  await press(del(rowOf(edited)));
  await idle();
  (heading() === "Notes" && !listed(edited) ? ok : bad)("7. delete via row button (admin) -> gone from list (DELETE)");
  (field("b").value === "" && !typingIn("b") ? ok : bad)("7a. list drawn again -> does not take the focus");
  const beStatus = (await fetch(`${BASE}/api/notes/${newId}`)).status;
  (beStatus === 404 ? ok : bad)(`7b. backend 404s the deleted note (UI<->patra agree, got ${beStatus})`);

  // 7c. a double click on a row's button: the list is drawn again in between, and the second click lands on
  //     the next row.
  for (const body of ["below", "clicked"]) await newNote(`${marker}-${body}`);
  await clickTab("Notes");
  calls = [];
  press(del(rowOf(`${marker}-clicked`)));
  await idle();
  press(del(rowOf(`${marker}-below`)), 2);
  await idle();
  (sent("DELETE").endsWith(" 200") && !listed(`${marker}-clicked`) && listed(`${marker}-below`) ? ok : bad)(
    "7c. double click on delete -> one note deleted", sent("DELETE"));

  // 8. RBAC-aware UI as a NON-ADMIN user: sign out, sign in as the operator, confirm the write
  //    surface (add form) IS present (an operator may write notes) but the admin-only
  //    delete control is NOT rendered on rows. The backend also enforces this (403 on a
  //    user DELETE — verify.py #19); the UI just mirrors the rule.
  await go("#/logout");
  await signIn("user1234");
  const userAdd = byClass(appEl, "addform")[0];
  const umark = marker + "-user";
  await addNote(umark);
  const urow = rowOf(umark);
  const urowNoDel = !!urow && !del(urow);
  (sessionTab() === "operator · sign out" && userAdd && urowNoDel ? ok : bad)(
    "8. operator role: add allowed (created), admin-only delete control hidden (RBAC-aware UI)");

  // 8b. an expired access token: the server refuses the write, the page redeems its refresh token and
  //     sends the write again; the user sees only the new note. That token works once, so the second
  //     expiry needs the one the first renewal returned.
  for (const round of ["first", "second"]) {
    await expire();
    calls = [];
    await addNote(`${marker}-${round}`);
    (listed(`${marker}-${round}`)
      && sent("POST") === "POST /api/notes 401, POST /api/v1/auth/refresh 200, POST /api/notes 201" ? ok : bad)(
      `8b. ${round} expiry of the access token -> refreshed once, write retried`, `${sent("POST")} ${errorText()}`);
  }

  // 8c. signing out ends the session on the server, not only in the page: neither token works again.
  calls = [];
  await go("#/logout");
  const left = [await me(session), await redeem(session)].join(" ");
  (sent("POST") === "POST /api/v1/auth/logout 204" && left === "401 401" && !sessionTab() && !errorText()
    && locationShim.hash === "#/" ? ok : bad)(
    "8c. sign out -> server refuses both tokens", `${sent("POST")}, access and refresh ${left}`);
  (visited.length > 5 && !visited.includes("#/logout") ? ok : bad)(
    "8d. going back does not come to #/logout", visited.join(" "));

  // 9. XSS-safety: a note body with HTML/script renders as a single TEXT node — the h()
  //    runtime appends String(x) (never innerHTML), so user content is never parsed as
  //    markup. (Backend storage injection-safety is covered by verify.py.) The direct POST
  //    bypasses the app session, so it carries its own admin token.
  const uiTok = (await (await post("/api/v1/auth/login", { password: "changeme" })).json()).accessToken;
  const xss = `<img src=x onerror=alert(1)> & <b>${marker}</b>`;
  const xssId = (await (await post("/api/notes", { body: xss }, uiTok)).json()).id;
  await go("#/notes");
  const xrow = byClass(appEl, "body").find((a) => text(a) === xss);
  const oneTextChild = !!xrow && xrow.children.length === 1 && typeof xrow.children[0] === "string";
  (oneTextChild ? ok : bad)("9. HTML/script note body renders as a single text node (XSS-safe by construction)");

  // 9b. the detail view is as public as the list, and as closed to changes.
  await go(`#/notes/${xssId}`);
  const editHint = text(byClass(appEl, "signin-hint")[0]);
  (heading() === `Note #${xssId}` && editHint === "Sign in to edit" && byTag(appEl, "button").length === 0
    ? ok : bad)("9b. #/notes/:id signed out -> readable, no edit form, no delete", editHint);

  // 10. signing out after the access token expired: the page must renew it to end the session, or the
  //     refresh token would outlive the sign-out by up to a week.
  await signIn("changeme");
  const first = session;
  await expire();
  calls = [];
  await go("#/logout");
  const route10 = sent("POST");
  const left10 = [await redeem(first), await me(session), await redeem(session)].join(" ");
  (route10 === "POST /api/v1/auth/logout 401, POST /api/v1/auth/refresh 200, POST /api/v1/auth/logout 204"
    && session !== first && left10 === "401 401 401" && !sessionTab() && !errorText() ? ok : bad)(
    "10. sign out with an expired access token -> renewed, then every token refused", `${route10}; ${left10}`);

  // 10b. the server ended the session itself: there is nothing left to end, so no error.
  await signIn("changeme");
  await post("/api/v1/auth/logout", { refreshToken: session.refreshToken }, session.accessToken);
  await go("#/logout");
  (!sessionTab() && !errorText() && locationShim.hash === "#/" ? ok : bad)(
    "10b. sign out of a session the server already ended -> signed out, no error", errorText());

  // 11. a sign-out the server did not carry out: the page forgets the tokens and says that the session
  //     is still open, which the refresh token proves.
  for (const [why, expired, matches, make, shown] of [
    ["503", false, isLogout, http(503), "HTTP 503"],
    ["no network", false, isLogout, noNetwork, "Failed to fetch"],
    ["expired, renewal answered 429", true, isRefresh, http(429), "HTTP 429"],
    ["expired, no network for the renewal", true, isRefresh, noNetwork, "Failed to fetch"],
    ["expired and renewed, then 503", true, (name) => isLogout(name) && calls.some(isRenewed), http(503), "HTTP 503"],
  ]) {
    await signIn("changeme");
    calls = [];
    if (expired) await expire();
    answer(matches, make);
    await go("#/logout");
    onFetch = null;
    const said = errorText();
    const alive = await redeem(session);
    (said === `error: the server could not end the session you left: ${shown}`
      && signInTab() && !sessionTab() && alive === 200 ? ok : bad)(
      `11. sign out, ${why} -> signed out here, and the page says the session is open`, `${said} [${alive}]`);
    await go("#/notes");
    (byClass(appEl, "signin-hint").length === 1 ? ok : bad)(`11b. sign out, ${why} -> the page holds no session`);
  }

  // 12. a renewal that fails without refusing the token: the write reports it, the session stays, and
  //     the next write renews.
  await signIn("changeme");
  for (const [why, make] of [
    ["no network", noNetwork],
    ["an answer that is not JSON", () => new Response("<html>", { status: 200 })],
    ["429", http(429)],
  ]) {
    const body = `${marker}-after ${why}`;
    await expire();
    answer(isRefresh, make);
    await addNote(body);
    onFetch = null;
    const said = errorText();
    const kept = sessionTab();
    calls = [];
    await addNote(body);
    const renewals = calls.filter((c) => c.startsWith("POST /api/v1/auth/refresh")).join(", ");
    (said && kept === "admin · sign out" && renewals === "POST /api/v1/auth/refresh 200" && listed(body) ? ok : bad)(
      `12. renewal fails (${why}) -> error shown, session kept, next write renews it`,
      `${said} / ${kept} / ${renewals} / ${errorText()}`);
  }

  // 13. two writes refused at once: the refresh token works once, so they must share one renewal. It
  //     is held until the server has refused both.
  await expire();
  await go("#/notes");
  calls = [];
  onFetch = async (name) => {
    while (isRefresh(name) && calls.filter((c) => c === "POST /api/notes 401").length < 2) await tick(5);
    return null;
  };
  const both = [`${marker}-pair a`, `${marker}-pair b`];
  const writes = both.map((body) => { type("b", body); return submit("addform"); });
  await Promise.all(writes);
  await idle();
  onFetch = null;
  const renewed = calls.filter((c) => c.startsWith("POST /api/v1/auth/refresh")).length;
  (renewed === 1 && both.every(listed) && sessionTab() ? ok : bad)(
    "13. two writes refused at once -> one renewal, both stored", `${renewed} renewals ${errorText()}`);

  // 14. a refused refresh token ends the session in the page too.
  await post("/api/v1/auth/logout", { refreshToken: session.refreshToken }, session.accessToken);
  await addNote(`${marker}-refused`);
  const said14 = errorText();
  const tab14 = signInTab() && !sessionTab();
  await go("#/");
  await go("#/notes");
  (said14 === "error: note not added: HTTP 401" && tab14 && byClass(appEl, "signin-hint").length === 1
    && !listed(`${marker}-refused`) ? ok : bad)("14. refused renewal -> write fails, page signed out", said14);
  await signIn("changeme");
  const kept14 = unsent();
  discard();
  (kept14 === `${marker}-refused` && !unsent() && !errorText() ? ok : bad)(
    "14b. signed in again -> the text is there until it is discarded", kept14);
  await go("#/logout");

  // 15. the sign-out does not reach the server while a renewal is under way: its answer must not sign
  //     the page in again.
  await signIn("changeme");
  await expire();
  type("b", `${marker}-late`);
  const answerRenewal = hold("POST /api/v1/auth/refresh");
  submit("addform");
  await idle();
  answer(isLogout, noNetwork);
  await go("#/logout");
  onFetch = null;
  calls = [];
  answerRenewal();
  await idle();
  const given15 = `${errorText()} [${unsent()}]`;
  await go("#/notes");
  (calls.includes("POST /api/v1/auth/refresh 200") && signInTab() && !sessionTab()
    && !listed(`${marker}-late`) ? ok : bad)("15. renewal answered after the sign-out -> page stays signed out");
  (given15.includes("error: note not added: HTTP 401") && given15.endsWith(` [${marker}-late]`) ? ok : bad)(
    "15b. the write it was for -> reported with its text", given15);
  discard();

  // 16. the role comes from /auth/me: when that fails there is no session, not one without a role, and
  //     none stays open on the server.
  for (const [why, make, shown] of [
    ["503", http(503), "error: sign-in failed: HTTP 503"],
    ["no network", noNetwork, "error: sign-in failed: Failed to fetch"],
  ]) {
    answer((name) => name === "GET /api/v1/auth/me", make);
    await signIn("changeme");
    onFetch = null;
    const said = errorText();
    const tab = signInTab() && !sessionTab();
    await go("#/notes");
    (said === shown && tab && byClass(appEl, "signin-hint").length === 1 && await refused(session) ? ok : bad)(
      `16. /auth/me fails at sign-in (${why}) -> error shown, not signed in`, `${said} ${sessionTab()}`);
  }

  // 17. a view that finishes loading after another was opened must not replace it.
  await signIn("changeme");
  const ids = {};
  for (const name of ["one", "two"]) ids[name] = await newNote(`${marker}-${name}`);
  const two = `#/notes/${ids.two}`;
  const shows = (id, body) => locationShim.hash === `#/notes/${id}` && heading() === `Note #${id}`
    && !errorText() && field("edit").value === body;
  const showsTwo = () => shows(ids.two, `${marker}-two`);
  for (const [view, address, request] of [
    ["home", "#/", "GET /api/health"],
    ["notes", "#/notes", "GET /api/notes"],
    ["note", `#/notes/${ids.one}`, `GET /api/notes/${ids.one}`],
  ]) {
    for (const [how, make] of [["", null], [" with an error", http(500)]]) {
      await go("#/login");
      const release = hold(request, make);
      await go(address);
      await go(two);
      release();
      await idle();
      (showsTwo() ? ok : bad)(`17. ${view} answered${how} after another note was opened -> that note stays`,
        `${heading()} ${errorText()}`);
    }
  }

  // 17b. a write that finishes after another view was opened: done, and the view stays.
  await go("#/notes");
  let release = hold("POST /api/notes");
  type("b", `${marker}-three`);
  submit("addform");
  await go(two);
  release();
  await idle();
  const afterAdd = showsTwo();
  await go("#/notes");
  (afterAdd && listed(`${marker}-three`) ? ok : bad)(
    "17b. add answered after a note was opened -> note stays, added");
  release = hold(`DELETE /api/notes/${ids.one}`);
  press(del(rowOf(`${marker}-one`)));
  await go(two);
  release();
  await idle();
  const afterDel = showsTwo();
  await go("#/notes");
  (afterDel && !listed(`${marker}-one`) ? ok : bad)(
    "17c. delete answered after a note was opened -> note stays, deleted");
  const other = await newNote(`${marker}-other`);
  await go(`#/notes/${other}`);
  release = hold(`PUT /api/notes/${other}`);
  type("edit", `${marker}-other, saved`);
  submit("editform");
  await go(two);
  type("edit", "half typed");
  release();
  await idle();
  (shows(ids.two, "half typed") && typingIn("edit") && await storedNote(other) === `${marker}-other, saved` ? ok : bad)(
    "17d. save answered while another note is edited -> edit goes on, saved", `${heading()} ${field("edit").value}`);
  await go(`#/notes/${other}`);
  release = hold(`DELETE /api/notes/${other}`);
  press(del(appEl));
  await go(two);
  type("edit", "half typed");
  release();
  await idle();
  (shows(ids.two, "half typed") && typingIn("edit") && await storedNote(other) === undefined ? ok : bad)(
    "17e. delete answered while another note is edited -> edit goes on, deleted",
    `${heading()} ${field("edit").value}`);

  // 17f. the same address opened again: the answer to the first drawing is older than what is shown.
  await go("#/login");
  const before = JSON.stringify(await storedNotes());
  release = hold("GET /api/notes", () => new Response(before));
  await go("#/notes");
  await go("#/login");
  await addNote(`${marker}-new`);
  type("b", "half typed");
  release();
  await idle();
  (listed(`${marker}-new`) && field("b").value === "half typed" ? ok : bad)(
    "17f. first list answered after the second -> dropped, text stays", field("b").value);

  // 18. the address a finished action leads to is already open: no hashchange, yet the view must change.
  await go(two);
  release = hold(`PUT /api/notes/${ids.two}`);
  type("edit", `${marker}-saved`);
  submit("editform");
  await go("#/notes");
  release();
  await idle();
  (listed(`${marker}-saved`) && !listed(`${marker}-two`) ? ok : bad)(
    "18. save answered with the list open -> new text");
  await go(two);
  release = hold(`DELETE /api/notes/${ids.two}`);
  press(del(appEl));
  await go("#/notes");
  release();
  await idle();
  (heading() === "Notes" && !listed(`${marker}-saved`) ? ok : bad)(
    "18b. delete answered with the list open -> gone");
  release = hold("POST /api/v1/auth/logout");
  await go("#/logout");
  await go("#/");
  release();
  await idle();
  (heading() === "Dashboard" && signInTab() && !sessionTab() ? ok : bad)(
    "18c. sign-out answered with Home open -> signed out");
  await go("#/login");
  release = hold("POST /api/v1/auth/login");
  type("pw", "changeme");
  submit("loginform");
  await go("#/notes");
  release();
  await idle();
  (sessionTab() === "admin · sign out" && byClass(appEl, "addform").length === 1 ? ok : bad)(
    "18d. sign-in answered with the list open -> signed in, add form shown");

  // 19. typing goes on while a write is answered: the text and the focus stay.
  release = hold("POST /api/notes");
  type("b", `${marker}-once`);
  submit("addform");
  submit("addform");
  type("b", "second, half typed");
  release();
  await idle();
  (listed(`${marker}-once`) && field("b").value === "second, half typed" && typingIn("b") ? ok : bad)(
    "19. next note typed while one is added -> text and focus stay", field("b").value);
  const copies = (await storedNotes()).filter((n) => n.body === `${marker}-once`).length;
  (copies === 1 ? ok : bad)("19b. Add pressed twice -> one note", `${copies}`);
  const id = await newNote(`${marker}-edited here`);
  const note = `#/notes/${id}`;
  await go(note);
  release = hold(`PUT /api/notes/${id}`);
  type("edit", "saved");
  submit("editform");
  type("edit", "saved, and more");
  release();
  await idle();
  (field("edit").value === "saved, and more" && typingIn("edit") && await storedNote(id) === "saved" ? ok : bad)(
    "19c. more typed while the note is saved -> text and focus stay, saved", `${heading()} ${field("edit").value}`);
  release = hold(`PUT /api/notes/${id}`);
  submit("editform");
  await go("#/notes");
  type("b", "half typed");
  release();
  await idle();
  (listed("saved, and more") && field("b").value === "half typed" && typingIn("b") ? ok : bad)(
    "19d. list drawn again after a save -> text and focus stay", field("b").value);
  // 19e. The field must not leave the page for that, or an input method starts its word again; a browser
  //      without moveBefore cannot help it.
  const seen = [];
  for (const [how, moveBefore] of [["with", focused.parentNode.moveBefore], ["without", undefined]]) {
    interrupted = 0;
    const make = documentShim.createElement;
    documentShim.createElement = (tag) => Object.assign(make(tag), { moveBefore });
    type("b", `${marker}-${how}`);
    submit("addform");
    type("b", "half typed");
    await idle();
    documentShim.createElement = make;
    seen.push(`${how}: ${interrupted} ${listed(`${marker}-${how}`)} ${field("b").value} ${typingIn("b")}`);
  }
  (seen.join(", ") === "with: 0 true half typed true, without: 1 true half typed true" ? ok : bad)(
    "19e. list drawn again -> the field stays in the page", seen.join(", "));

  // 19f. saved twice at once, the older text could be stored last.
  for (const reopened of [false, true]) {
    await go(note);
    release = hold(`PUT /api/notes/${id}`);
    calls = [];
    type("edit", "first");
    submit("editform");
    if (reopened) for (const address of ["#/notes", note]) await go(address);
    type("edit", "first, second");
    submit("editform");
    await idle();
    const early = sent("PUT");
    release();
    await idle();
    (!early && sent("PUT") === Array(2).fill(`PUT /api/notes/${id} 200`).join(", ")
      && await storedNote(id) === "first, second" ? ok : bad)(
      `19f. saved again${reopened ? " in a new view" : ""} while a save is under way -> sent after its answer`,
      `${early} / ${sent("PUT")}`);
  }

  // 19g. what the page says and shows after two saves depends on both.
  await go(note);
  release = hold(`PUT /api/notes/${id}`, http(503));
  type("edit", "third");
  submit("editform");
  type("edit", "third, fourth");
  submit("editform");
  await go("#/notes");
  release();
  await idle();
  (await storedNote(id) === "third, fourth" && listed("third, fourth") && !errorText() && !unsent() ? ok : bad)(
    "19g. the first of two saves fails, the second does not -> no error left", `${errorText()} [${unsent()}]`);
  await go(note);
  release = hold(`PUT /api/notes/${id}`);
  for (const body of ["x", "y"]) { type("edit", body); submit("editform"); }
  type("edit", "x");
  release();
  await idle();
  (await storedNote(id) === "y" && shows(id, "x") ? ok : bad)(
    "19h. the first text typed again meanwhile -> it stays in the field", `${heading()} ${field("edit").value}`);
  release = hold(`PUT /api/notes/${id}`, null, true);
  calls = [];
  for (let i = 0; i < 2; i++) submit("editform");
  await idle();
  await go("#/logout");
  release();
  await idle();
  (sent("PUT") === `PUT /api/notes/${id} 200` && await storedNote(id) === "x" && !errorText() && !unsent() ? ok : bad)(
    "19i. the same text saved twice, signed out before the answer -> one save, not called a failure",
    `${sent("PUT")} ${errorText()} [${unsent()}]`);
  await signIn("changeme");

  // 20. a failed action is reported above the open view, and the view stays usable.
  answer((name) => name.startsWith("POST"), http(503));
  type("b", "not lost");
  await submit("addform");
  await idle();
  (errorText() === "error: note not added: HTTP 503" && field("b").value === "not lost" ? ok : bad)(
    "20. add fails -> reported, text back in the field", `${errorText()} [${field("b").value}]`);
  submit("addform");
  type("b", "and the next");
  await idle();
  (errorText() === "error: note not added: HTTP 503" && field("b").value === "not lost and the next" ? ok : bad)(
    "20b. add fails while the next note is typed -> both texts in the field", `${errorText()} [${field("b").value}]`);
  onFetch = null;
  type("b", `${marker}-again`);
  await submit("addform");
  await idle();
  (listed(`${marker}-again`) && !errorText() && field("b").value === "" ? ok : bad)(
    "20c. second try succeeds -> added, no error left", errorText());
  answer((name) => name.startsWith("DELETE"), http(503));
  for (let i = 0; i < 2; i++) {
    windowShim.scrollY = 900;
    await press(del(rowOf(`${marker}-again`)));
    await idle();
  }
  const id20 = (await storedNotes()).find((n) => n.body === `${marker}-again`).id;
  (errorText() === `error: note ${id20} not deleted: HTTP 503` && listed(`${marker}-again`)
    && windowShim.scrollY === 0 ? ok : bad)(
    "20d. row delete fails twice -> the last one reported, in sight; row stays", errorText());
  await go(note);
  type("edit", "half typed");
  const clean20 = errorText();
  await press(del(appEl));
  await idle();
  (!clean20 && errorText() === `error: note ${id} not deleted: HTTP 503` && field("edit").value === "half typed"
    ? ok : bad)("20e. delete fails in the note's view -> reported, text stays", `${clean20} ${errorText()}`);
  answer((name) => name.startsWith("PUT"), http(503));
  await submit("editform");
  await idle();
  (errorText() === `error: note ${id} not saved: HTTP 503` && field("edit").value === "half typed" ? ok : bad)(
    "20f. save fails -> reported, text stays", `${errorText()} [${field("edit").value}]`);

  // 20g. the view the text came from is gone: the report carries the text, line breaks included.
  const next = await newNote("as it was");
  release = hold(`PUT /api/notes/${id}`, http(503));
  type("edit", "line one\nline two");
  submit("editform");
  await go(`#/notes/${next}`);
  type("edit", "half typed");
  release();
  await idle();
  (errorText() === `error: note ${id} not saved: HTTP 503` && unsent() === "line one\nline two"
    && heading() === `Note #${next}` && field("edit").value === "half typed" && typingIn("edit") ? ok : bad)(
    "20g. save fails while another note is edited -> edit goes on, unsaved text shown", `${errorText()} [${unsent()}]`);
  discard();
  await go("#/notes");
  release = hold("POST /api/notes", http(503));
  type("b", "not lost");
  submit("addform");
  const load = hold(`GET /api/notes/${id}`);
  await go(note);
  release();
  await idle();
  load();
  await idle();
  (errorText() === "error: note not added: HTTP 503" && unsent() === "not lost" && heading() === `Note #${id}`
    ? ok : bad)("20h. add fails while a note loads -> report and text outlive the loading",
    `${errorText()} [${unsent()}]`);
  discard();

  // 20i. a list that does not load: what is typed stays, and its tab, though open already, tries again.
  await go("#/notes");
  answer((name) => name === "GET /api/notes", http(503));
  type("b", `${marker}-unlisted`);
  submit("addform");
  type("b", "half typed");
  await idle();
  (errorText() === "error: not loaded: HTTP 503" && field("b").value === "half typed" ? ok : bad)(
    "20i. list fails to load after an add -> reported, text stays", `${errorText()} [${field("b").value}]`);
  await go("#/");
  const failed20 = [errorText(), heading()].join();
  onFetch = null;
  await clickTab("Home");
  (failed20 === "error: not loaded: HTTP 503," && heading() === "Dashboard" && !errorText() ? ok : bad)(
    "20j. Home fails to load -> reported; its tab loads it", `${failed20} ${heading()} ${errorText()}`);

  // 21. a wrong password: the form stays, and the right one works in it.
  await go("#/logout");
  await signIn("wrong password");
  const said21 = errorText();
  type("pw", "changeme");
  await submit("loginform");
  await idle();
  (said21 === "error: sign-in failed: HTTP 401" && sessionTab() === "admin · sign out" && heading() === "Notes"
    && !errorText() ? ok : bad)("21. wrong password -> reported, form stays and signs in", `${said21} ${errorText()}`);

  // 22. sign-ins and sign-outs that overtake each other: the last one counts, and no other session stays
  //     open on the server.
  const admin = session;
  release = hold("POST /api/v1/auth/logout");
  await go("#/logout");
  await signIn("user1234");
  release();
  await idle();
  (sessionTab() === "operator · sign out" && !errorText() && await me(session) === 200 && await refused(admin)
    ? ok : bad)("22. sign-out answered after the next sign-in -> new session stays, old one ended", sessionTab());
  // The same with a sign-out that needs a renewal, which the server refuses.
  await expire();
  release = hold("POST /api/v1/auth/refresh", http(401));
  await go("#/logout");
  await signIn("changeme");
  release();
  await idle();
  await go("#/");
  (sessionTab() === "admin · sign out" && !errorText() && await me(session) === 200 ? ok : bad)(
    "22a. its renewal refused after the next sign-in -> new session stays", sessionTab());
  // Signed out while the token is renewed for a write. The logout still has the old token, and the server's
  // answer to it comes after the new one.
  pairs = [session];
  await expire();
  await go("#/notes");
  type("b", "too late");
  let renewals = 0;
  let logouts = 0;
  onFetch = async (name) => {
    if (isRefresh(name)) renewals++;
    while (isRefresh(name) && !logouts) await tick(5);
    if (!isLogout(name) || logouts++) return null;
    while (!calls.some(isRenewed)) await tick(5);
    return http(401)();
  };
  calls = [];
  submit("addform");
  while (!renewals) await tick(5);
  await go("#/logout");
  onFetch = null;
  const alive = [];
  for (const pair of pairs) if (!(await refused(pair))) alive.push(pairs.indexOf(pair));
  (sent("POST /api/v1/auth/logout").endsWith(" 204") && pairs.length === 2 && !alive.length ? ok : bad)(
    "22f. sign out while the token is renewed for a write -> neither pair works", `${sent("POST")}, alive: ${alive}`);
  discard();
  await signIn("user1234");
  pairs = [session];
  await go(note);
  await go("#/login");
  release = hold("POST /api/v1/auth/login");
  type("pw", "changeme");
  submit("loginform");
  await go(note);
  type("edit", "half typed");
  release();
  await idle();
  (sessionTab() === "admin · sign out" && del(appEl) && shows(id, "half typed") && typingIn("edit")
    && await refused(pairs[0]) ? ok : bad)(
    "22b. signed in over another session while a note is edited -> edit goes on, old session ended", sessionTab());
  pairs = [];
  await go("#/login");
  release = hold("POST /api/v1/auth/login");
  type("pw", "changeme");
  submit("loginform");
  await idle();
  type("pw", "user1234");
  submit("loginform");
  await idle();
  release();
  await idle();
  (sessionTab() === "operator · sign out" && pairs.length === 2 && await refused(pairs[1])
    && await me(pairs[0]) === 200 ? ok : bad)(
    "22c. first of two sign-ins answered last -> the second counts, the first is ended", sessionTab());
  release = hold("POST /api/v1/auth/login", http(401));
  await go("#/login");
  type("pw", "wrong password");
  submit("loginform");
  await idle();
  type("pw", "changeme");
  submit("loginform");
  await idle();
  release();
  await idle();
  (sessionTab() === "admin · sign out" && !errorText() ? ok : bad)(
    "22d. a refusal answered after the next sign-in -> not reported", errorText());
  pairs = [];
  await go("#/login");
  release = hold("POST /api/v1/auth/login");
  type("pw", "changeme");
  submit("loginform");
  await go("#/logout");
  release();
  await idle();
  (signInTab() && !sessionTab() && heading() === "Dashboard" && pairs.length === 1 && await refused(pairs[0])
    ? ok : bad)("22e. sign-in answered after a sign-out -> signed out, its session ended", sessionTab());

  // 23. a write is sent as the user who made it, or not at all.
  await signIn("user1234");
  const id23 = await newNote("as it was");
  await go(`#/notes/${id23}`);
  await expire();
  release = hold(`PUT /api/notes/${id23}`);
  type("edit", "by the operator");
  submit("editform");
  type("edit", "by the operator, twice");
  submit("editform");
  await go("#/logout");
  await signIn("changeme");
  calls = [];
  release();
  await idle();
  (sent("P") === `PUT /api/notes/${id23} 401` && await storedNote(id23) === "as it was"
    && errorText() === `error: note ${id23} not saved: you are signed out`
    && unsent() === "by the operator, twice" ? ok : bad)(
    "23. saves refused after another user signed in -> not sent as that user, the last reported",
    `${sent("P")} ${errorText()} [${unsent()}]`);
  await signIn("user1234");
  release = hold("POST /api/notes");
  await go("#/notes");
  type("b", "by the operator");
  submit("addform");
  await go("#/logout");
  await signIn("changeme");
  type("b", "by the admin");
  release();
  await idle();
  (unsent() === "by the operator" && field("b").value === "by the admin" ? ok : bad)(
    "23a. a new note likewise -> its text not put into that user's field", `[${unsent()}] ${field("b").value}`);
  discard();

  // 23b. the session is over and the list is drawn without its form: the text in it is shown.
  release = hold("POST /api/notes", () => new Response(JSON.stringify({ id: 1 }), { status: 201 }));
  await go("#/notes");
  type("b", "added");
  submit("addform");
  await idle();
  await post("/api/v1/auth/logout", { refreshToken: session.refreshToken }, session.accessToken);
  type("b", "not lost");
  await submit("addform");
  await idle();
  release();
  await idle();
  (signInTab() && byClass(appEl, "addform").length === 0 && unsent() === "not lost" ? ok : bad)(
    "23b. add form gone with the session -> text shown", `${errorText()} [${unsent()}]`);

  // 23c. a save refused because the session is over: its text is there after signing in, too, once.
  discard();
  await signIn("changeme");
  await go(`#/notes/${id23}`);
  await post("/api/v1/auth/logout", { refreshToken: session.refreshToken }, session.accessToken);
  type("edit", "a long");
  await submit("editform");
  type("edit", "a long edit");
  await submit("editform");
  await idle();
  await clickTab("Sign in");
  await signIn("changeme");
  await go(`#/notes/${id23}`);
  (unsent() === "a long edit" && field("edit").value === "as it was" ? ok : bad)(
    "23c. save refused with the session over -> text still shown after signing in", `${errorText()} [${unsent()}]`);

  // 23d. signing out takes along what is kept, and what is typed, even when Home does not load any more.
  await go("#/notes");
  type("b", "a draft");
  release = hold("GET /api/health");
  await go("#/logout");
  await clickTab("Notes");
  release();
  await idle();
  (signInTab() && !unsent() && !errorText() ? ok : bad)(
    "23d. sign out -> the next user sees no text of this one", `${errorText()} [${unsent()}]`);

  // 24. Save sends the text as it is.
  await signIn("changeme");
  const lines = "  line one\nline two\n\nline four\n";
  const id24 = await newNote(lines);
  await go(`#/notes/${id24}`);
  const shown24 = field("edit").value;
  await submit("editform");
  await idle();
  (heading() === "Notes" && shown24 === lines && await storedNote(id24) === lines ? ok : bad)(
    "24. note with line breaks saved unchanged -> unchanged", JSON.stringify([shown24, await storedNote(id24)]));

  // 25. what the views show and refuse.
  const year = text(byTag(rowOf(`${marker}-again`), "time")[0]);
  (year.includes(`${new Date().getFullYear()}`) ? ok : bad)("25. a new note's time is in this year", year);
  await go("#/");
  const stats = byTag(appEl, "dl")[0].children.map(text);
  const count = (await storedNotes()).length;
  (count > 5 && stats[stats.indexOf("Notes") + 1] === `${count}` ? ok : bad)(
    "25b. Home shows the number of notes", `${stats} / ${count}`);
  await go("#/login");
  (field("pw").attrs.type === "password" ? ok : bad)("25c. the password field hides what is typed");
  calls = [];
  await submit("loginform");
  await go("#/notes");
  type("b", "  ");
  await submit("addform");
  await go(note);
  type("edit", " \n ");
  await submit("editform");
  await idle();
  (!sent("P") && heading() === `Note #${id}` ? ok : bad)("25d. blank forms are not sent", sent("P"));
  (submitted.size === 3 && reloaded.size === 0 ? ok : bad)(
    "25e. no form reloads the page", `${[...submitted]} / ${[...reloaded]}`);

  code = fail.length ? 1 : 0;
} catch (e) {
  bad("harness", String(e && e.message || e));
} finally {
  // Wait for the server to actually exit so a follow-on run never races its shutdown.
  if (srv.pid !== undefined && srv.exitCode === null && srv.signalCode === null) {
    const exited = new Promise((r) => srv.once("exit", r));
    srv.kill();
    await exited;
  }
}

console.log(`\n=== ${pass.length} passed, ${fail.length} failed ===`);
for (const [n, why] of fail) console.log(`  FAILED: ${n} ${why}`);
process.exit(code);

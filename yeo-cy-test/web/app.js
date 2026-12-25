function h(t, p, ...c) {
  if (typeof t === "function") return t(Object.assign({}, p, { children: c }));
  const e = document.createElement(t);
  for (const k in (p || {})) {
    const v = p[k];
    if (k === "className") e.className = v;
    else if (k.slice(0, 2) === "on" && typeof v === "function") e.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in e) e[k] = v;
    else if (v != null && v !== false) e.setAttribute(k, v);
  }
  const add = (x) => { if (x == null || x === false || x === true) return; if (Array.isArray(x)) x.forEach(add); else e.append(x.nodeType ? x : String(x)); };
  c.forEach(add);
  return e;
}

const api = async (url, init) => {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json());
};
let session = null;
let turns = 0;
const isAuthed = () => session !== null;
const isAdmin = () => session !== null && session.role === "admin";
const bearer = (who) => who ? { Authorization: "Bearer " + who.accessToken } : {};
const postJson = (url, body, who) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...bearer(who) }, body: JSON.stringify(body) });
async function redeem(mine) {
  const res = await postJson("/api/v1/auth/refresh", { refreshToken: mine.refreshToken }, null);
  if (res.status === 401) {
    if (session === mine) session = null;
    return false;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const next = (await res.json());
  mine.accessToken = next.accessToken;
  mine.refreshToken = next.refreshToken;
  return true;
}
async function renew(mine) {
  if (!mine.renewal) mine.renewal = redeem(mine);
  try {
    return await mine.renewal;
  } finally {
    mine.renewal = null;
  }
}
async function send(method, url, body) {
  const mine = session;
  const once = () => {
    if (body === undefined) return fetch(url, { method, headers: bearer(mine) });
    return fetch(url, { method, headers: { "Content-Type": "application/json", ...bearer(mine) }, body });
  };
  const res = await once();
  if (res.status !== 401 || !mine || session !== mine) return res;
  if (!(await renew(mine)) || session !== mine) return res;
  return once();
}
async function sendNote(method, url, body) {
  const res = await send(method, url, JSON.stringify({ body }));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json());
}
async function openSession(password) {
  const res = await postJson("/api/v1/auth/login", { password }, null);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const opened = (await res.json());
  try {
    const me = await fetch("/api/v1/auth/me", { headers: bearer(opened) });
    if (!me.ok) throw new Error(`HTTP ${me.status}`);
    opened.role = ((await me.json())).role;
  } catch(e) {
    endSession(opened);
    throw e;
  }
  return opened;
}
async function endSession(old) {
  const once = () => postJson("/api/v1/auth/logout", { refreshToken: old.refreshToken }, old);
  const used = old.accessToken;
  try {
    let res = await once();
    if (res.status === 401 && old.accessToken !== used) res = await once();
    if (res.status === 401) {
      if (!(await renew(old))) return;
      res = await once();
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch(e) {
    report(`the server could not end the session you left: ${e.message}`, null);
  }
}
function signOut() {
  const old = session;
  session = null;
  turns++;
  unsentTexts.replaceChildren();
  shown = "";
  if (old) endSession(old);
  history.replaceState(null, "", "#/");
  goTo("#/");
}
async function listNotes() {
  return api("/api/notes");
}
async function getNote(id) {
  return api(`/api/notes/${id}`);
}
async function addNote(body) {
  return sendNote("POST", "/api/notes", body);
}
async function updateNote(id, body) {
  return sendNote("PUT", `/api/notes/${id}`, body);
}
async function deleteNote(id) {
  const res = await send("DELETE", `/api/notes/${id}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}
const topbar = h("header", { className: "topbar" });
const failures = h("div", null);
const unsentTexts = h("div", null);
const main = h("main", null);
let address = "";
let shown = "";
let drawings = 0;
function drawHeader() {
  const active = address.indexOf("#/notes") === 0 ? "notes" : address === "#/login" ? "login" : "home";
  const cls = (name) => (name === active ? "tab active" : "tab");
  topbar.replaceChildren(h("span", { className: "brand" }, "SecureYeoman"), h("nav", null, h("a", { className: cls("home"), href: "#/" }, "Home"), h("a", { className: cls("notes"), href: "#/notes" }, "Notes"), session ? h("a", { className: "tab session", href: "#/logout" }, `${session.role} · sign out`) : h("a", { className: cls("login"), href: "#/login" }, "Sign in")));
}
function report(message, unsent) {
  const line = h("p", { className: "err" }, `error: ${message}`);
  const kept = unsent ? h("div", null, line, h("pre", { className: "unsent", style: "white-space: pre-wrap" }, unsent), h("button", { className: "discard", onclick: () => kept.remove() }, "discard this text")) : null;
  if (kept) unsentTexts.append(kept); else failures.append(line);
  drawHeader();
  window.scrollTo(0, 0);
  return kept || line;
}
function mount(view) {
  const old = shown === address ? main.querySelector("input, textarea") : null;
  const field = view.querySelector("input, textarea");
  const typing = old !== null && old === document.activeElement;
  if (old && field) {
    main.append(view);
    const place = field.parentNode;
    if (place.moveBefore) place.moveBefore(old, field); else place.insertBefore(old, field);
    field.remove();
    main.firstChild.remove();
  } else {
    main.replaceChildren(view);
  }
  shown = address;
  if (typing) old.focus();
  if (old && old.value && !field) report("you are signed out", old.value);
}
async function draw() {
  address = location.hash;
  drawings++;
  const mine = drawings;
  if (address === "#/logout") {
    signOut();
    return;
  }
  drawHeader();
  try {
    const view = await load();
    if (mine === drawings) mount(view);
  } catch(e) {
    if (mine !== drawings) return;
    if (shown !== address) main.replaceChildren();
    shown = address;
    report(`not loaded: ${e.message}`, null);
  }
}
function load() {
  if (address === "#/login") return Login();
  if (address !== "#/notes" && address.indexOf("#/notes/") !== 0) return Home();
  const id = parseInt(address.slice(8), 10);
  return Number.isNaN(id) ? Notes() : NoteDetail(id);
}
function goTo(next) {
  address = next;
  location.hash = next;
  draw();
}
function backToList(here) {
  if (here === drawings || location.hash === "#/notes") goTo("#/notes");
}
function fmtTime(created) {
  return new Date(created * 1000).toLocaleString();
}
function DeleteButton({ id }) {
  const here = drawings;
  const onDelete = async () => {
    failures.replaceChildren();
    try {
      await deleteNote(id);
      backToList(here);
    } catch(e) {
      report(`note ${id} not deleted: ${e.message}`, null);
    }
  };
  return isAdmin() ? h("button", { className: "del", onclick: onDelete }, "delete") : null;
}
function NoteRow({ note }) {
  return (h("li", { className: "note", "data-id": note.id }, h("a", { className: "body", href: `#/notes/${note.id}` }, note.body), h("span", { className: "meta" }, h("time", null, fmtTime(note.created)), DeleteButton({ id: note.id }))));
}
async function Home() {
  const health = await api("/api/health");
  const notes = await listNotes();
  return (h("section", { className: "view" }, h("h1", null, "Dashboard"), h("dl", { className: "stats" }, h("dt", null, "Service"), h("dd", null, health.service), h("dt", null, "Status"), h("dd", { className: "ok" }, health.status), h("dt", null, "Version"), h("dd", null, health.version), h("dt", null, "Notes"), h("dd", null, `${notes.length}`), h("dt", null, "Session"), h("dd", null, session ? session.role : "signed out"))));
}
async function Login() {
  const onLogin = async (ev) => {
    ev.preventDefault();
    const pw = (document.getElementById("pw")).value;
    if (!pw) return;
    failures.replaceChildren();
    turns++;
    const mine = turns;
    try {
      const next = await openSession(pw);
      const unused = mine === turns ? session : next;
      if (unused) endSession(unused);
      if (mine !== turns) return;
      session = next;
      goTo(location.hash === "#/login" ? "#/notes" : location.hash);
    } catch(e) {
      if (mine === turns) report(`sign-in failed: ${e.message}`, null);
    }
  };
  return (h("section", { className: "view" }, h("h1", null, "Sign in"), h("form", { className: "loginform", onsubmit: onLogin }, h("input", { id: "pw", type: "password", placeholder: "password", autocomplete: "off" }), h("button", null, "Sign in")), h("p", { className: "hint" }, "admin → changeme · operator → user1234")));
}
async function Notes() {
  const notes = await listNotes();
  const here = drawings;
  const onAdd = async (ev) => {
    ev.preventDefault();
    const input = document.getElementById("b");
    const body = input.value.trim();
    if (!body) return;
    const mine = session;
    failures.replaceChildren();
    input.value = "";
    try {
      await addNote(body);
      backToList(here);
    } catch(e) {
      const same = session && session === mine && shown === address;
      const field = (same ? document.getElementById("b") : null);
      if (field) field.value = field.value ? `${body} ${field.value}` : body;
      report(`note not added: ${e.message}`, field ? null : body);
    }
  };
  const adder = isAuthed() ? h("form", { className: "addform", onsubmit: onAdd }, h("input", { id: "b", placeholder: "write a note…", autocomplete: "off" }), h("button", null, "Add")) : h("p", { className: "signin-hint" }, h("a", { href: "#/login" }, "Sign in"), " to add notes");
  return (h("section", { className: "view" }, h("h1", null, "Notes"), adder, h("ul", { className: "notes" }, notes.map((note) => NoteRow({ note }))), h("footer", { className: "count" }, `${notes.length} note(s)`)));
}
const saves = {};
function save(id, body) {
  const before = saves[id];
  if (before && before.body === body && before.by === session) return before.done;
  const own = { body, by: session, done: null };
  const run = async () => {
    try {
      if (before) await before.done;
    } catch(e) {
    }
    try {
      if (session !== own.by) throw new Error("you are signed out");
      await updateNote(id, body);
    } finally {
      if (saves[id] === own) saves[id] = null;
    }
  };
  saves[id] = own;
  own.done = run();
  return own.done;
}
async function NoteDetail(id) {
  const note = await getNote(id);
  const here = drawings;
  let refused = null;
  const onSave = async (ev) => {
    ev.preventDefault();
    const field = document.getElementById("edit");
    const body = field.value;
    if (!body.trim()) return;
    failures.replaceChildren();
    try {
      await save(id, body);
      if (refused) refused.remove();
      if (saves[id]) return;
      if (here !== drawings || field.value === body) backToList(here);
    } catch(e) {
      if (refused) refused.remove();
      refused = report(`note ${id} not saved: ${e.message}`, session && here === drawings ? null : body);
    }
  };
  const editor = isAuthed() ? h("form", { className: "editform", onsubmit: onSave }, h("textarea", { id: "edit", rows: "6", cols: "40", value: note.body }), h("button", null, "Save")) : h("p", { className: "signin-hint" }, h("a", { href: "#/login" }, "Sign in"), " to edit");
  return (h("section", { className: "view" }, h("h1", null, `Note #${id}`), editor, h("p", { className: "when" }, `created ${fmtTime(note.created)}`), h("p", { className: "actions" }, h("a", { className: "back", href: "#/notes" }, "← all notes"), DeleteButton({ id }))));
}
function open() {
  failures.replaceChildren();
  draw();
}
window.addEventListener("hashchange", () => {
  if (location.hash !== address) open();
});
window.addEventListener("click", (ev) => {
  if (ev.detail < 2) return;
  ev.preventDefault();
  ev.stopPropagation();
}, true);
window.addEventListener("click", (ev) => {
  if ((ev.target).hash === location.hash) open();
});
document.getElementById("app").replaceChildren(topbar, failures, unsentTexts, main);
draw();

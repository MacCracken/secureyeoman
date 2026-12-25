// SecureYeoman dashboard — the single source of truth for the frontend.
//
// web/app.js is GENERATED from this file by `cyrius build --target=js`
// (cyrius 6.1.11+ TS/TSX → browser-JS + JSX emitter); do not hand-edit app.js.
// JSX lowers to the emitter's `h(tag, props, ...children)` runtime, which
// appends string children as text nodes (never innerHTML) — user-supplied note
// bodies are XSS-safe by construction. (h() skips null/false children, so the
// RBAC-conditional controls below render nothing when not permitted.)
//
// A hash router swaps views into #app without server round-trips, exercising the
// full /api/notes CRUD against the Cyrius (sandhi + patra) backend:
//   #/            → Home   (live service status + note count)
//   #/notes       → Notes  (list [public] + add [auth]; per-row open / delete [admin])
//   #/notes/:id   → Note   (detail: view [public] + edit (PUT) [auth] + delete [admin])
//   #/login       → Sign in (POST /api/v1/auth/login); #/logout ends the session on the server
//
// Note READS are public; WRITES are RBAC-gated by the backend (create/update need
// brain:write, DELETE needs admin — see src/auth.cyr + verify.py #19). The session's
// tokens are held IN MEMORY (a page reload requires re-login — acceptable for the probe).
// The access token lives 15 minutes; a 401 redeems the refresh token once and retries. The UI mirrors the
// backend's rules (hides controls the session can't use), but the backend is the
// authority — it enforces 401/403 regardless of what the UI shows.
interface Note {
  id: number;
  body: string;
  created: number;
}

interface Health {
  status: string;
  service: string;
  version: string;
}

type Fetcher = <T>(url: string, init?: RequestInit) => Promise<T>;

const api: Fetcher = async <T,>(url: string, init?: RequestInit): Promise<T> => {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
};

// ── auth session (in-memory) ──
interface Session {
  accessToken: string;
  refreshToken: string;
  role: string;
  renewal: Promise<boolean> | null; // the one under way
}

// The session the page acts for. A request keeps the one it was started with, so it is never sent as another user.
let session: Session | null = null;

// Counts sign-ins and sign-outs: the last one decides who is signed in, however late the others are answered.
let turns = 0;

const isAuthed = (): boolean => session !== null;
const isAdmin = (): boolean => session !== null && session.role === "admin";

const bearer = (who: Session | null): Record<string, string> =>
  who ? { Authorization: "Bearer " + who.accessToken } : {};

const postJson = (url: string, body: unknown, who: Session | null): Promise<Response> =>
  fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...bearer(who) },
    body: JSON.stringify(body),
  });

// Redeem the refresh token for a new pair; false when the session is over. It works once, so concurrent
// 401s share one call. Only a 401 refuses the token: after any other failure (429 from the sign-in limit,
// 503, no network) it may still work, so that throws and the session stays.
async function redeem(mine: Session): Promise<boolean> {
  const res = await postJson("/api/v1/auth/refresh", { refreshToken: mine.refreshToken }, null);
  if (res.status === 401) {
    if (session === mine) session = null;
    return false;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const next = (await res.json()) as Session;
  mine.accessToken = next.accessToken;
  mine.refreshToken = next.refreshToken;
  return true;
}
async function renew(mine: Session): Promise<boolean> {
  if (!mine.renewal) mine.renewal = redeem(mine);
  try {
    return await mine.renewal;
  } finally {
    mine.renewal = null;
  }
}

// A signed request; an expired access token is renewed and the request sent again, unless the page has
// left the session by then.
async function send(method: string, url: string, body?: string): Promise<Response> {
  const mine = session;
  const once = (): Promise<Response> => {
    if (body === undefined) return fetch(url, { method, headers: bearer(mine) });
    return fetch(url, { method, headers: { "Content-Type": "application/json", ...bearer(mine) }, body });
  };
  const res = await once();
  if (res.status !== 401 || !mine || session !== mine) return res;
  if (!(await renew(mine)) || session !== mine) return res;
  return once();
}

async function sendNote(method: string, url: string, body: string): Promise<Note> {
  const res = await send(method, url, JSON.stringify({ body }));
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as Note;
}

async function openSession(password: string): Promise<Session> {
  const res = await postJson("/api/v1/auth/login", { password }, null);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const opened = (await res.json()) as Session;
  try {
    // The role decides which controls to show, so the page has no session until it is known.
    const me = await fetch("/api/v1/auth/me", { headers: bearer(opened) });
    if (!me.ok) throw new Error(`HTTP ${me.status}`);
    opened.role = ((await me.json()) as { role: string }).role;
  } catch (e) {
    endSession(opened);
    throw e;
  }
  return opened;
}

// Ends, on the server too, a session the page has left, so neither token can be used again. An expired
// access token is renewed first, or the refresh token would outlive the sign-out by up to a week.
async function endSession(old: Session): Promise<void> {
  const once = (): Promise<Response> => postJson("/api/v1/auth/logout", { refreshToken: old.refreshToken }, old);
  const used = old.accessToken;
  try {
    let res = await once();
    if (res.status === 401 && old.accessToken !== used) res = await once(); // renewed for a write meanwhile
    if (res.status === 401) {
      if (!(await renew(old))) return; // the server had already ended it
      res = await once();
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    report(`the server could not end the session you left: ${e.message}`, null);
  }
}

// The page forgets the session before the server answers, so a late answer finds nothing to change.
function signOut(): void {
  const old = session;
  session = null;
  turns++;
  unsentTexts.replaceChildren(); // nor does the next user see what this one typed
  shown = "";
  if (old) endSession(old);
  history.replaceState(null, "", "#/"); // going back must not come to #/logout, which would sign out again
  goTo("#/");
}

async function listNotes(): Promise<Note[]> {
  return api<Note[]>("/api/notes");
}

async function getNote(id: number): Promise<Note> {
  return api<Note>(`/api/notes/${id}`);
}

async function addNote(body: string): Promise<Note> {
  return sendNote("POST", "/api/notes", body);
}

async function updateNote(id: number, body: string): Promise<Note> {
  return sendNote("PUT", `/api/notes/${id}`, body);
}

async function deleteNote(id: number): Promise<void> {
  const res = await send("DELETE", `/api/notes/${id}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// ── page ──
const topbar = <header className="topbar" />;
const failures = <div />;
const unsentTexts = <div />;
const main = <main />;
let address = ""; // the one drawn last
let shown = ""; // the one whose view is in the page; not yet `address` while that loads
let drawings = 0; // begun so far: a handler that knows its view's number can tell whether another was opened

function drawHeader(): void {
  const active = address.indexOf("#/notes") === 0 ? "notes" : address === "#/login" ? "login" : "home";
  const cls = (name: string) => (name === active ? "tab active" : "tab");
  topbar.replaceChildren(
    <span className="brand">SecureYeoman</span>,
    <nav>
      <a className={cls("home")} href="#/">Home</a>
      <a className={cls("notes")} href="#/notes">Notes</a>
      {session
        ? <a className="tab session" href="#/logout">{`${session.role} · sign out`}</a>
        : <a className={cls("login")} href="#/login">Sign in</a>}
    </nav>,
  );
}

// Says what went wrong above the open view, which stays as it is; it need not be the one the action was
// started in. It stays until the user opens an address or starts another action. With `unsent`, typed text
// that no field holds, or only one that signing in again takes away, it stays until the user discards it or
// signs out. The answer to a write can come after that, and its text then stays too.
function report(message: string, unsent: string | null): Element {
  const line = <p className="err">{`error: ${message}`}</p>;
  const kept = unsent
    ? <div>
        {line}
        <pre className="unsent" style="white-space: pre-wrap">{unsent}</pre>
        <button className="discard" onclick={() => kept.remove()}>discard this text</button>
      </div>
    : null;
  if (kept) unsentTexts.append(kept);
  else failures.append(line);
  drawHeader(); // the session may have ended
  window.scrollTo(0, 0);
  return kept || line;
}

// Puts a view into the page. When the same address is drawn again the user may be typing there, so the
// field moves over, with its text and focus.
function mount(view: JSX.Element): void {
  const old = shown === address ? main.querySelector("input, textarea") : null;
  const field = view.querySelector("input, textarea");
  const typing = old !== null && old === document.activeElement;
  if (old && field) {
    main.append(view);
    // moveBefore, which not every browser has, does not interrupt a word being typed with an input method.
    const place = field.parentNode as any;
    if (place.moveBefore) place.moveBefore(old, field);
    else place.insertBefore(old, field);
    field.remove();
    main.firstChild.remove();
  } else {
    main.replaceChildren(view);
  }
  shown = address;
  if (typing) old.focus();
  if (old && old.value && !field) report("you are signed out", old.value);
}

// Draws the open address. An answer that arrives after the next drawing began is dropped.
async function draw(): Promise<void> {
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
  } catch (e) {
    if (mine !== drawings) return;
    if (shown !== address) main.replaceChildren();
    shown = address;
    report(`not loaded: ${e.message}`, null);
  }
}

function load(): Promise<JSX.Element> {
  if (address === "#/login") return Login();
  if (address !== "#/notes" && address.indexOf("#/notes/") !== 0) return Home();
  const id = parseInt(address.slice(8), 10);
  return Number.isNaN(id) ? Notes() : NoteDetail(id);
}

// Opens an address, or draws it again when it is already open.
function goTo(next: string): void {
  address = next; // the hashchange has nothing left to do
  location.hash = next;
  draw();
}

// After a note was changed from drawing `here`: the list, unless the user has opened something else.
function backToList(here: number): void {
  if (here === drawings || location.hash === "#/notes") goTo("#/notes");
}

function fmtTime(created: number): string {
  return new Date(created * 1000).toLocaleString();
}

// DELETE is admin-only (backend enforces it); only surface the control to admins.
function DeleteButton({ id }: { id: number }): JSX.Element | null {
  const here = drawings;
  const onDelete = async (): Promise<void> => {
    failures.replaceChildren();
    try {
      await deleteNote(id);
      backToList(here);
    } catch (e) {
      report(`note ${id} not deleted: ${e.message}`, null);
    }
  };
  return isAdmin() ? <button className="del" onclick={onDelete}>delete</button> : null;
}

function NoteRow({ note }: { note: Note }): JSX.Element {
  return (
    <li className="note" data-id={note.id}>
      <a className="body" href={`#/notes/${note.id}`}>{note.body}</a>
      <span className="meta">
        <time>{fmtTime(note.created)}</time>
        {DeleteButton({ id: note.id })}
      </span>
    </li>
  );
}

async function Home(): Promise<JSX.Element> {
  const health = await api<Health>("/api/health");
  const notes = await listNotes();
  return (
    <section className="view">
      <h1>Dashboard</h1>
      <dl className="stats">
        <dt>Service</dt>
        <dd>{health.service}</dd>
        <dt>Status</dt>
        <dd className="ok">{health.status}</dd>
        <dt>Version</dt>
        <dd>{health.version}</dd>
        <dt>Notes</dt>
        <dd>{`${notes.length}`}</dd>
        <dt>Session</dt>
        <dd>{session ? session.role : "signed out"}</dd>
      </dl>
    </section>
  );
}

async function Login(): Promise<JSX.Element> {
  const onLogin = async (ev: Event): Promise<void> => {
    ev.preventDefault();
    const pw = (document.getElementById("pw") as HTMLInputElement).value;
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
    } catch (e) {
      if (mine === turns) report(`sign-in failed: ${e.message}`, null);
    }
  };
  return (
    <section className="view">
      <h1>Sign in</h1>
      <form className="loginform" onsubmit={onLogin}>
        <input id="pw" type="password" placeholder="password" autocomplete="off" />
        <button>Sign in</button>
      </form>
      <p className="hint">{"admin → changeme · operator → user1234"}</p>
    </section>
  );
}

async function Notes(): Promise<JSX.Element> {
  const notes = await listNotes();
  const here = drawings;

  const onAdd = async (ev: Event): Promise<void> => {
    ev.preventDefault();
    const input = document.getElementById("b") as HTMLInputElement;
    const body = input.value.trim();
    if (!body) return;
    const mine = session;
    failures.replaceChildren();
    input.value = ""; // what is typed from here on is the next note
    try {
      await addNote(body);
      backToList(here);
    } catch (e) {
      const same = session && session === mine && shown === address; // else the field may be another user's
      const field = (same ? document.getElementById("b") : null) as HTMLInputElement | null;
      if (field) field.value = field.value ? `${body} ${field.value}` : body;
      report(`note not added: ${e.message}`, field ? null : body);
    }
  };

  // Adding a note needs an authenticated session; otherwise prompt to sign in.
  const adder = isAuthed()
    ? <form className="addform" onsubmit={onAdd}>
        <input id="b" placeholder="write a note…" autocomplete="off" />
        <button>Add</button>
      </form>
    : <p className="signin-hint"><a href="#/login">Sign in</a>{" to add notes"}</p>;

  return (
    <section className="view">
      <h1>Notes</h1>
      {adder}
      <ul className="notes">{notes.map((note) => NoteRow({ note }))}</ul>
      <footer className="count">{`${notes.length} note(s)`}</footer>
    </section>
  );
}

// The last save of each note, while it is under way. The next one waits for it, or the older text could be
// stored last; one of the same text is the same save.
interface Save {
  body: string;
  by: Session | null;
  done: Promise<void> | null;
}
const saves: Record<number, Save | null> = {};

function save(id: number, body: string): Promise<void> {
  const before = saves[id];
  if (before && before.body === body && before.by === session) return before.done;
  const own: Save = { body, by: session, done: null };
  const run = async (): Promise<void> => {
    try {
      if (before) await before.done;
    } catch (e) {} // which is reported where that one was started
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

async function NoteDetail(id: number): Promise<JSX.Element> {
  const note = await getNote(id);
  const here = drawings;
  let refused: Element | null = null; // the report of the last save that failed

  const onSave = async (ev: Event): Promise<void> => {
    ev.preventDefault();
    const field = document.getElementById("edit") as HTMLTextAreaElement;
    const body = field.value;
    if (!body.trim()) return;
    failures.replaceChildren();
    try {
      await save(id, body);
      if (refused) refused.remove(); // an older text, which this one replaces
      if (saves[id]) return; // a newer one is still to be stored
      if (here !== drawings || field.value === body) backToList(here); // else more was typed since
    } catch (e) {
      if (refused) refused.remove();
      refused = report(`note ${id} not saved: ${e.message}`, session && here === drawings ? null : body);
    }
  };

  // Editing needs a session; deleting needs admin. Read stays public.
  const editor = isAuthed()
    ? <form className="editform" onsubmit={onSave}>
        <textarea id="edit" rows="6" cols="40" value={note.body} />
        <button>Save</button>
      </form>
    : <p className="signin-hint"><a href="#/login">Sign in</a>{" to edit"}</p>;

  return (
    <section className="view">
      <h1>{`Note #${id}`}</h1>
      {editor}
      <p className="when">{`created ${fmtTime(note.created)}`}</p>
      <p className="actions">
        <a className="back" href="#/notes">← all notes</a>
        {DeleteButton({ id })}
      </p>
    </section>
  );
}

// The user asks for an address. A link to the open one fires no hashchange, but must work too, say after a
// view that did not load.
function open(): void {
  failures.replaceChildren();
  draw();
}
window.addEventListener("hashchange", () => {
  if (location.hash !== address) open(); // else goTo has drawn it
});
// The second click of a double click may land on what the first has moved there, such as the next note's
// "delete", so it does nothing.
window.addEventListener("click", (ev) => {
  if (ev.detail < 2) return;
  ev.preventDefault();
  ev.stopPropagation();
}, true);
window.addEventListener("click", (ev) => {
  if ((ev.target as HTMLAnchorElement).hash === location.hash) open();
});
document.getElementById("app").replaceChildren(topbar, failures, unsentTexts, main);
draw();

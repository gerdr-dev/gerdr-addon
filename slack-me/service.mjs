// Messages people send *you* on Slack (direct messages, optionally @-mentions and everything said in small channels)
// → Gerdr events, and replies → Slack, as
// you. No Slack app: it uses the session the Slack desktop app is signed in with, which slackctl imports
// (`slackctl auth import-desktop` → ~/.config/agent-slack/credentials.json: an xoxc token plus the d cookie).
//
// Receiving is `slackctl listen` (v0.3.0+): Slack's real-time socket (rtm.connect, what the desktop client uses) as
// JSON lines, kept alive and reconnected by slackctl. Measured on an Enterprise Grid: a DM arrives on the connection of
// any of its workspaces (DMs are org-wide), and the enterprise address itself refuses rtm.connect
// (enterprise_is_restricted) — so one listener, on one workspace, is enough and the right one.
// Sending goes through `slackctl message send`, so what the add-on posts is exactly what an agent with slackctl would
// (a message with a footer aside: slackctl can't send blocks, see postWithFooter).
// The same credentials are still read here for the few Web API calls listen doesn't cover (names, files, long text).
//
// Talks to Gerdr in JSON lines: stdin gets hello / settings / event, stdout sends status / event.

import { createInterface } from "node:readline";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";

const DATA = process.env.GERDR_ADDON_DATA || process.cwd();
const CREDS = path.join(os.homedir(), ".config", "agent-slack", "credentials.json");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const status = (text) => out({ type: "status", text });
const log = (...a) => console.error(new Date().toISOString(), ...a);
let zh = true;
const T = (z, e) => (zh ? z : e);

// Node 18 is the first with a global fetch. An older one says so in Settings → Add-ons rather than crash-looping.
const NEED_NODE = 18;
const tooOld = () =>
  Number(process.versions.node.split(".")[0]) < NEED_NODE || typeof fetch !== "function"
    ? T(
        `需要 Node ${NEED_NODE} 以上，现在是 v${process.versions.node}（${process.execPath}）`,
        `Needs Node ${NEED_NODE}+; this is v${process.versions.node} (${process.execPath})`,
      )
    : "";

let settings = {};
let proc = null; // the running `slackctl listen`
let ws_ = null; // { url, name, token, cookie }: the workspace we listen on
let me = "";
let stopping = false;
let backoff = 1000;
let reconnectTimer = null;
let lastImport = 0;
const names = new Map(); // user id → display name
const byName = new Map(); // a name someone goes by (display / real / user name) → user id, for @-mentions going out
const kinds = new Map(); // channel id → { kind: "im" | "mpim" | "channel", members?, name?, at }
const KIND_TTL = 3600_000; // people join and leave channels: a channel's size is asked again after this
let connectedAt = 0; // when this process first heard Slack: a thread started after it has been seen whole, live

// ---- slackctl ----

// The login shell's PATH usually has it, but `go install` puts it in ~/go/bin, which not every PATH lists
async function slackctlPath() {
  const want = (settings.slackctl || "slackctl").replace(/^~(?=\/)/, os.homedir());
  if (want.includes("/")) return want;
  const dirs = [...(process.env.PATH ?? "").split(":"), path.join(os.homedir(), "go", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  for (const d of dirs) {
    const p = path.join(d, want);
    if (await access(p, constants.X_OK).then(() => true, () => false)) return p;
  }
  return "";
}

async function slackctl(args) {
  const bin = await slackctlPath();
  if (!bin) throw new Error(T("找不到 slackctl", "slackctl not found"));
  return new Promise((resolve, reject) =>
    execFile(bin, args, { timeout: 60_000, maxBuffer: 10 << 20 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim().split("\n").pop())) : resolve(stdout),
    ),
  );
}

// The desktop app rotates its session now and then; importing again picks up the current one. At most every 10
// minutes, so a session that is really gone (signed out) doesn't turn into a loop of keychain reads.
async function importDesktop() {
  if (Date.now() - lastImport < 10 * 60_000) return false;
  lastImport = Date.now();
  log("slackctl auth import-desktop");
  await slackctl(["auth", "import-desktop"]);
  return true;
}

// The workspace to listen on: the one the setting names (a substring of its address or name), else slackctl's
// default, else the first. Never the enterprise address: it refuses the real-time socket.
async function pickWorkspace() {
  const c = JSON.parse(await readFile(CREDS, "utf8"));
  const usable = (c.workspaces ?? []).filter((w) => w.auth?.xoxc_token && !/\.enterprise\.slack\.com/.test(w.workspace_url));
  const q = (settings.workspace ?? "").trim().toLowerCase();
  const w = q
    ? usable.find((w) => w.workspace_url.toLowerCase().includes(q) || (w.workspace_name ?? "").toLowerCase().includes(q))
    : usable.find((w) => w.workspace_url === c.default) || usable[0];
  if (!w) throw new Error(q ? T(`slackctl 里没有「${q}」这个工作区`, `No workspace "${q}" in slackctl`) : T("slackctl 里没有可用的工作区", "No usable workspace in slackctl"));
  const d = w.auth.xoxd_cookie ?? "";
  return {
    url: w.workspace_url.replace(/\/$/, ""),
    name: w.workspace_name || w.workspace_url,
    token: w.auth.xoxc_token,
    // Stored either way depending on where it was imported from: send it encoded, once
    cookie: `d=${encodeURIComponent(safeDecode(d))}`,
  };
}
const safeDecode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

// ---- Slack Web API, as the signed-in person ----

class AuthError extends Error {}

async function api(method, params = {}) {
  const r = await fetch(`${ws_.url}/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${ws_.token}`, Cookie: ws_.cookie, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
    // fetch has no deadline of its own: on a slow network a lookup before a send held the post back over 3 minutes
    // (2026-12-18), long enough for the agent to post it again by hand
    signal: AbortSignal.timeout(15_000),
  });
  const j = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
  if (!j.ok) {
    const E = /invalid_auth|not_authed|token_revoked|token_expired|account_inactive/.test(j.error) ? AuthError : Error;
    throw new E(`${method}: ${j.error}`);
  }
  return j;
}

async function nameOf(user) {
  if (!user) return "";
  if (names.has(user)) return names.get(user);
  let n = user;
  try {
    const j = await api("users.info", { user });
    n = j.user?.profile?.display_name || j.user?.real_name || j.user?.name || user;
    for (const a of [j.user?.profile?.display_name, j.user?.real_name, j.user?.profile?.real_name, j.user?.name]) if (a) byName.set(a, user);
  } catch {}
  names.set(user, n);
  return n;
}

// Slack writes a mention as <@U123> (or <@U123|name>): whoever reads the event, a person or an agent, needs the name.
// The rest goes from Slack's mrkdwn to Markdown, which is what Gerdr draws events and messages with (a chat bubble
// showed *bold* as italic and <url|label> as is).
async function readable(text) {
  const ids = [...new Set([...(text ?? "").matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]))];
  const got = new Map(await Promise.all(ids.map(async (id) => [id, await nameOf(id)])));
  return toMarkdown((text ?? "").replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id) => `@${got.get(id) ?? id}`));
}

// *bold* → **bold**, ~strike~ → ~~strike~~, • bullets → "- ", <url|label> → [label](url), <url> → url,
// <#C123|name> → #name, &lt; &gt; &amp; decoded. Code (``` blocks, `spans`) keeps its text, URLs and entities aside.
function toMarkdown(text) {
  // Slack wraps URLs in <…> inside code too ("<https://a.com>" in a pasted JSON): unwrapped there as well
  const decode = (t) =>
    t
      .replace(/<((?:https?|mailto):[^|>]+)(?:\|[^>]*)?>/g, "$1")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? decode(part)
        : decode(
            part
              .replace(/<#[A-Z0-9]+\|([^>]*)>/g, "#$1")
              .replace(/<!(here|channel|everyone)>/g, "@$1")
              .replace(/<((?:https?|mailto):[^|>]+)\|([^>]+)>/g, "[$2]($1)")
              .replace(/<((?:https?|mailto):[^>]+)>/g, "$1")
              .replace(/^(\s*)[•◦▪]\s*/gm, (_, ind) => `${"  ".repeat(Math.ceil(ind.length / 2))}- `)
              .replace(/(^|[^*\w])\*(?![\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, "$1**$2**")
              .replace(/(^|[^~\w])~(?![\s~])([^~\n]*?[^\s~])~(?![~\w])/g, "$1~~$2~~"),
          ),
    )
    .join("");
}

// listen only flags D… DMs; a group DM it lets through (or a channel message) is told apart here, with the channel's
// member count (you included) for smallChannel. Asked once per channel an hour.
async function kindOf(channel) {
  if (channel.startsWith("D")) return { kind: "im" };
  const had = kinds.get(channel);
  if (had && Date.now() - had.at < KIND_TTL) return had;
  let k = { kind: "channel", at: Date.now() };
  try {
    const j = await api("conversations.info", { channel, include_num_members: "true" });
    k = { kind: j.channel?.is_im ? "im" : j.channel?.is_mpim ? "mpim" : "channel", members: j.channel?.num_members, name: j.channel?.name, at: Date.now() };
  } catch (e) {
    // Not cached for long: a failed lookup must not make a small channel's messages vanish for an hour
    log("conversations.info failed", channel, e.message);
    k.at = Date.now() - KIND_TTL + 60_000;
  }
  kinds.set(channel, k);
  return k;
}

/** smallChannel: a channel with at most this many members (you included) is heard in full; 0 = off. */
const smallMax = (st = settings) => Math.max(0, Math.floor(Number(st.smallChannel) || 0));
/** threads: a channel thread you said something in or were @-mentioned in is heard in full. On unless turned off. */
const threadsOn = (st = settings) => st.threads !== false;
/** afterMe: for this many minutes after you speak at a channel's top level, what others say there is heard; 0 = off. */
const afterMin = (st = settings) => Math.max(0, Math.floor(Number(st.afterMe ?? 30) || 0));
/** Whether listen has to pass every channel message (each of these is decided here, not by slackctl's filter). */
const needAll = (st = settings) => smallMax(st) > 0 || threadsOn(st) || afterMin(st) > 0;

// ---- conversations you're in ----
//
// Slack notifies you of replies in a thread you posted in or were @-mentioned in, and in a busy channel the talk right
// after you said something is usually to you. Neither comes with an @ (2026-11-25: a colleague answered the user's
// "什么环境" in the thread with just a link, and a channel discussion kept going under the user's messages; neither
// reached the secretary). So what you say, and where you're @-mentioned, is remembered here, on disk so a restart
// doesn't forget it: threads by "<channel>/<thread ts>" → last activity (ms), channels → when you last spoke at the
// top level (ms).

const INVOLVED = path.join(DATA, "involved.json");
const THREAD_DAYS = 30; // a thread quiet for longer is forgotten
let involved = { threads: {}, spoke: {} };
let saveTimer = null;

async function loadInvolved() {
  try {
    const j = JSON.parse(await readFile(INVOLVED, "utf8"));
    involved = { threads: j.threads ?? {}, spoke: j.spoke ?? {} };
  } catch {}
}

function saveInvolved() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const old = Date.now() - THREAD_DAYS * 86400_000;
    for (const [k, at] of Object.entries(involved.threads)) if (at < old) delete involved.threads[k];
    for (const [k, at] of Object.entries(involved.spoke)) if (at < old) delete involved.spoke[k];
    await mkdir(DATA, { recursive: true }).catch(() => {});
    await writeFile(INVOLVED, JSON.stringify(involved)).catch((e) => log("save involved failed", e.message));
  }, 2000);
}

function joinThread(channel, threadTs) {
  involved.threads[`${channel}/${threadTs}`] = Date.now();
  saveInvolved();
}

// A thread that started before this process was listening may hold something of yours it never saw (said before the
// add-on was updated, or while Gerdr was off): asked of Slack once, the answer kept. Later threads were seen whole, so
// they are never asked about, which keeps this to a handful of calls in a channel-heavy workspace.
const asked = new Map(); // thread key → when Slack said you're not in it
let askedThisMinute = { at: 0, n: 0 };
async function inThread(channel, threadTs) {
  const key = `${channel}/${threadTs}`;
  if (involved.threads[key]) return true;
  if (Number(threadTs) * 1000 >= connectedAt) return false;
  if (Date.now() - (asked.get(key) ?? 0) < 3600_000) return false;
  // conversations.replies is rate limited (tier 3, ~50 a minute): a burst of old threads waking up mustn't use it all
  if (Date.now() - askedThisMinute.at > 60_000) askedThisMinute = { at: Date.now(), n: 0 };
  if (++askedThisMinute.n > 20) return false;
  asked.set(key, Date.now());
  try {
    const j = await api("conversations.replies", { channel, ts: threadTs, limit: "200" });
    const mine = (j.messages ?? []).some((m) => m.user === me || (m.text ?? "").includes(`<@${me}>`) || (m.text ?? "").includes(`<@${me}|`));
    if (mine) joinThread(channel, threadTs);
    return mine;
  } catch (e) {
    log("conversations.replies failed", key, e.message);
    return false;
  }
}

// What you say in a channel: its thread is yours from then on (your top-level message starts one), and the top level
// is heard for a while
function onMine(ev, ck) {
  if (ck !== "channel") return;
  joinThread(ev.channel, ev.thread_ts || ev.ts);
  if (!ev.thread_ts || ev.subtype === "thread_broadcast") {
    involved.spoke[ev.channel] = Date.now();
    saveInvolved();
  }
}

// ---- the connection: `slackctl listen` ----

// `listen` came in slackctl v0.3.0; an older one says so instead of failing on every start
const listenOK = new Map(); // slackctl path → has listen
async function hasListen(bin) {
  if (!listenOK.has(bin)) listenOK.set(bin, await slackctl(["listen", "--help"]).then(() => true, () => false));
  return listenOK.get(bin);
}

const INSTALL = "go install github.com/cluas/slackctl/cmd/slackctl@latest";

async function connect() {
  clearTimeout(reconnectTimer);
  if (stopping) return;
  const old = tooOld();
  if (old) return status(old);
  const bin = await slackctlPath();
  if (!bin) {
    return status(
      T(
        `找不到 slackctl：先装（${INSTALL}，或 brew tap cluas/tap && brew install slackctl），或在设置里填它的路径`,
        `slackctl not found: install it (${INSTALL}, or brew tap cluas/tap && brew install slackctl), or set its path`,
      ),
    );
  }
  if (!(await hasListen(bin))) {
    return status(T(`slackctl 太旧，没有 listen（要 v0.3.0 以上）：${INSTALL}`, `slackctl is too old to listen (needs v0.3.0+): ${INSTALL}`));
  }
  try {
    try {
      ws_ = await pickWorkspace();
    } catch (e) {
      // No credentials yet (or not for that workspace): import them from the desktop app, which is the whole point
      status(T("从 Slack 桌面版导入登录…", "Importing the sign-in from Slack desktop…"));
      if (!(await importDesktop())) throw e;
      ws_ = await pickWorkspace();
    }
  } catch (e) {
    log("connect failed", e.message);
    return later(T(`连不上：${e.message}`, `Can't connect: ${e.message}`));
  }

  // DMs, group DMs and @-mentions only, no bots: listen drops the rest of the workspace's traffic itself. It keeps the
  // socket alive and reconnects on its own; it exits only when it can't go on (sign-in rejected, Slack refusing).
  // With smallChannel, threads or afterMe on, every channel message has to come through (yours too, to know where you
  // are) and onMessage sorts them. That costs nothing on Slack's side: the socket carries all of your channels either
  // way and slackctl filters locally (internal/listen/event.go), so only this process parses more lines.
  // Reactions too: a colleague's 👌 on what you asked is often the whole answer (2026-11-27: a wait on a DM never heard
  // one). listen passes non-message events unfiltered, so every reaction in the workspace comes; onReaction keeps those
  // on your own messages.
  const args = ["listen", "--workspace", ws_.url, "--include-bots=false", "--types", "message,reaction_added"];
  if (!needAll()) args.push("--mentions-or-dms");
  const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
  proc = p;
  let ended = ""; // "auth" | "refused": the last control line before it exits
  let lastErr = "";
  createInterface({ input: p.stdout }).on("line", (line) => {
    let f;
    try {
      f = JSON.parse(line);
    } catch {
      return;
    }
    if (f.type === "_connected" || f.type === "_reconnected") {
      backoff = 1000;
      me = f.self?.id ?? me;
      connectedAt ||= Date.now();
      status(T(`已连上 ${ws_.name}（${f.self?.name ?? me}）`, `Connected to ${ws_.name} (${f.self?.name ?? me})`));
      log(f.type, ws_.url, me);
    } else if (f.type === "_auth_error") ended = "auth";
    else if (f.type === "_connect_error") ended = "refused";
    if (f.type?.startsWith("_")) {
      if (f.error) lastErr = f.error;
      return;
    }
    if (f.type === "message" && p === proc) onMessage(f).catch((e) => log("message failed", e.message));
    else if (f.type === "reaction_added" && p === proc) onReaction(f).catch((e) => log("reaction failed", e.message));
  });
  createInterface({ input: p.stderr }).on("line", (line) => {
    log("slackctl:", line);
    if (line.trim()) lastErr = line.trim();
  });
  p.on("error", (e) => (lastErr = e.message));
  p.on("close", async (code) => {
    // A listener replaced on purpose (settings changed, shutting down) isn't a disconnection
    if (proc !== p || stopping) return;
    proc = null;
    log("slackctl listen exited", code, ended, lastErr);
    if (ended === "auth") {
      const again = await importDesktop().catch((err) => (log("import failed", err.message), false));
      if (again) return later(T("登录过期，已从 Slack 桌面版重新导入，重连中…", "Sign-in expired; imported again from Slack desktop, reconnecting…"), 1000);
      return later(
        T(`登录失效（${lastErr}）：打开 Slack 桌面版登录后会自动重试`, `Sign-in no longer valid (${lastErr}): sign in to Slack desktop, it retries by itself`),
        10 * 60_000,
      );
    }
    if (ended === "refused") {
      return later(T(`Slack 不让这个工作区实时连接（${lastErr}）：在设置里换一个工作区`, `Slack refuses a real-time connection here (${lastErr}): pick another workspace in settings`), 10 * 60_000);
    }
    later(T(`连接断了（${lastErr || code}），重连中…`, `Disconnected (${lastErr || code}), reconnecting…`));
  });
}

function stopListen() {
  const p = proc;
  proc = null;
  p?.kill();
}

function later(text, wait) {
  status(text);
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, wait ?? backoff);
  if (wait === undefined) backoff = Math.min(backoff * 2, 60_000);
}

// ---- Slack → events ----

const allowList = () =>
  (settings.allow ?? "")
    .split(/[,，\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);

// A listen line: { type: "message", subtype?, channel, ts, thread_ts?, user, bot_id?, text, from_self, is_mention, is_dm }.
// It has no files and cuts text at 2000 characters, so every message is read again in full. Nothing in the line says
// whether files came with it: Slack's current uploads carry no file_share subtype, so "@a @b + a screenshot" arrived as
// just "@a @b" while only image-only messages (empty text) got their files. Only DMs, @-mentions, small channels and
// conversations you're in get this far, so one conversations.history call each is nothing next to the rate limit.

const mentionsMe = (text) => !!me && ((text ?? "").includes(`<@${me}>`) || (text ?? "").includes(`<@${me}|`));
// When this add-on last posted in a channel: what it sends is you too, and must not read as a note to yourself
const justSent = new Map();

async function onMessage(ev) {
  // listen already drops edits, deletions, joins…; files, thread broadcasts and /me are someone saying something
  if (ev.subtype && !["file_share", "thread_broadcast", "me_message"].includes(ev.subtype)) return;
  if (ev.bot_id || !ev.user || !ev.channel || !ev.ts) return;
  // What you say yourself isn't a message *to* you, but it tells where you are in the conversation. Except when you
  // @ yourself in it: that's a note to yourself, "@me get the API for this here" written in a colleague's DM, meant
  // for whatever acts on your behalf (2026-12-03: it was dropped like the rest of what you say). Not what this add-on
  // just posted for an agent, though: a reply that names you would come back as new work.
  const self = ev.from_self || ev.user === me;
  // What you say in a conversation without @-ing yourself comes out as its own kind, `mine`, keyed like the others'
  // messages there: whatever follows that conversation learns you answered it yourself. 2026-12-10: a colleague's DM
  // question sat in a board's 待办 for hours after you had answered it in Slack, as nothing ever told the board. Its
  // own kind, so a trigger that starts work on every DM never starts one on your own words.
  let mine = false;
  if (self) {
    if (!ev.is_dm && (threadsOn() || afterMin())) onMine(ev, (await kindOf(ev.channel)).kind);
    // What this add-on just posted for an agent is known to whoever sent it
    if (Date.now() - (justSent.get(ev.channel) ?? 0) < 20_000) return;
    if (!me || !(ev.is_mention || mentionsMe(ev.text))) {
      if (settings.mine === false) return;
      mine = true;
    }
  }
  const allow = allowList();
  if (!self && allow.length && !allow.includes(ev.user)) return;

  const info = ev.is_dm ? { kind: "im" } : await kindOf(ev.channel);
  const ck = info.kind;
  const small = ck === "channel" && smallMax() > 0 && info.members > 0 && info.members <= smallMax();
  // A thread that's partly yours, or the top level right after you spoke there: the conversation is with you though
  // the message doesn't @ you
  let followed = false;
  let kind;
  // A note to yourself is an @-mention wherever it's written, a DM included: a DM's kind says someone wrote to you.
  // In a DM it's about that conversation (keyed by it, the answer goes there); in a channel, its thread like any @.
  if (mine) {
    // Only where others' messages there would come in too: a DM, a group DM, a small channel, a thread you're in, a
    // channel's top level while "keep taking after I speak" lasts (onMine above just started it)
    if (ck === "mpim" && settings.groupDMs === false) return;
    kind = "mine";
    if (ck === "channel" && !small) {
      if (ev.thread_ts && ev.thread_ts !== ev.ts) {
        if (!threadsOn()) return;
      } else if (afterMin()) followed = true;
      else return;
    }
  } else if (self) {
    kind = "mention";
    if (ck !== "im" && ck !== "mpim" && !small && threadsOn()) joinThread(ev.channel, ev.thread_ts || ev.ts);
  } else if (ck === "im") kind = "direct";
  else if (ck === "mpim") {
    if (settings.groupDMs === false) return;
    kind = "direct";
  } else if (settings.mentions && ev.is_mention) {
    kind = "mention";
    // Being @-mentioned puts you in the thread (a top-level @ starts one): the answers under it come in too
    if (threadsOn()) joinThread(ev.channel, ev.thread_ts || ev.ts);
  }
  // A channel of a few people is talk among them, you included, like a group DM: a colleague's answer there comes
  // without a thread or an @ (2026-11-23: an agent waiting for one couldn't, as nothing but @-mentions came in). Its
  // own kind, so a panel that starts work on every DM doesn't on every word said here; following one still works.
  else if (small) kind = "channel";
  else if (ev.thread_ts && ev.thread_ts !== ev.ts && threadsOn() && (await inThread(ev.channel, ev.thread_ts))) {
    // Same key as the @-mention that brought you in, so whatever follows that conversation hears this
    kind = "thread";
    joinThread(ev.channel, ev.thread_ts);
  } else if (!ev.thread_ts && afterMin() && Date.now() - (involved.spoke[ev.channel] ?? 0) <= afterMin() * 60_000) {
    // The top level, keyed by the channel like a small channel's
    kind = "channel";
    followed = true;
  } else return;

  const full = await fullMessage(ev.channel, ev.ts, ev.thread_ts).catch((e) => (log("fetch message failed", e.message), null));
  if (full) ev = { ...ev, ...(await withShared(full.text ?? ev.text, full)) };
  const raw = ev.text ?? "";
  const text = await readable(raw);

  // Replies go in the message's thread, except a DM's or a small channel's top level, which is a conversation already.
  // An @-mention in a small channel too: keyed apart, a colleague's un-@'d answer right under it would be another
  // conversation, and a task following the mention would never hear it.
  const whole = kind === "direct" || small || followed || (self && (ck === "im" || ck === "mpim"));
  const threadTs = ev.thread_ts || (whole ? undefined : ev.ts);
  const who = await nameOf(ev.user);
  const files = await download(ev);
  // What was said just before, yours included (only others' messages become events): a reply like "新版没用" means
  // nothing to whoever reads it without the question it answers
  // Where it was said, in words, for whoever shows an answer going back: "回给 乔巴" read as a DM when it went to a
  // channel's thread (2026-11-23)
  const chan = info.name ? `#${info.name}` : T("频道", "channel");
  const place = ck === "im" ? T("私聊", "DM") : ck === "mpim" ? T("群私聊", "group DM") : threadTs ? T(`${chan} 的消息列`, `${chan} thread`) : chan;
  const context = await before(ev.channel, ev.ts, ev.thread_ts).catch((e) => (log("fetch context failed", e.message), []));
  out({
    type: "event",
    event: {
      id: `slack-me:${ev.channel}:${ev.ts}`,
      kind,
      // The conversation: a DM, group DM or small channel is one, its threads each another; in a channel you're
      // @-mentioned in, the thread
      key: whole && !ev.thread_ts ? ev.channel : `${ev.channel}/${threadTs}`,
      actor: ev.user,
      title: `${mine ? T("我", "Me") : self ? T("我给自己", "Note to self") : who}: ${text.split("\n")[0].replace(/\*\*/g, "").slice(0, 80)}`,
      text: text + (files.length ? `\n\n${files.map((f) => (f.path ? T(`[附件] ${f.path}`, `[attachment] ${f.path}`) : T(`[附件没下] ${f.name}：${f.error}`, `[attachment not downloaded] ${f.name}: ${f.error}`))).join("\n")}` : ""),
      url: `${ws_.url}/archives/${ev.channel}/p${ev.ts.replace(".", "")}`,
      data: { channel: ev.channel, channelType: ck, place, user: ev.user, userName: who, ts: ev.ts, threadTs, text: raw, files, workspace: ws_.url, context, ...(mine ? { me: true } : self && { toSelf: true }) },
      // An answer goes out as you: subscribers that reply should mean to
      reply: { kind: "slack-me.send", data: { channel: ev.channel, threadTs, takesFiles: true } },
    },
  });
}

// A reaction listen passes on as Slack sent it: { type: "reaction_added", user, reaction, item: { type, channel, ts },
// item_user, event_ts }. Only someone else's reaction on a message of yours is news to you, and only where a message
// there would have come in. Its own kind, keyed like that conversation's messages, so whatever follows the
// conversation hears it while a panel that starts work on every DM doesn't start one on every 👍.
async function onReaction(ev) {
  const item = ev.item ?? {};
  if (item.type !== "message" || !item.channel || !item.ts || !ev.user || !me) return;
  if (ev.item_user !== me || ev.user === me) return;
  const allow = allowList();
  if (allow.length && !allow.includes(ev.user)) return;

  const channel = item.channel;
  const info = channel.startsWith("D") ? { kind: "im" } : await kindOf(channel);
  const ck = info.kind;
  if (ck === "mpim" && settings.groupDMs === false) return;
  // The message reacted to, for its thread and its words. replies takes a thread reply's ts as well as a parent's.
  const j = await api("conversations.replies", { channel, ts: item.ts, limit: "1" }).catch((e) => (log("fetch reacted message failed", e.message), null));
  const msg = (j?.messages ?? []).find((m) => m.ts === item.ts) ?? j?.messages?.[0] ?? null;
  const threadTs = msg?.thread_ts && msg.thread_ts !== item.ts ? msg.thread_ts : undefined;
  const small = ck === "channel" && smallMax() > 0 && info.members > 0 && info.members <= smallMax();
  let key;
  if (ck === "im" || ck === "mpim" || small) key = threadTs ? `${channel}/${threadTs}` : channel;
  else {
    // A channel: the thread your message is in or starts, if you're following it (what you say there joins you)
    const t = threadTs ?? item.ts;
    if (!threadsOn() || !(await inThread(channel, t))) return;
    key = `${channel}/${t}`;
  }

  const who = await nameOf(ev.user);
  const said = msg ? (await readable(msg.text ?? "")).split("\n")[0].replace(/\*\*/g, "").slice(0, 60) : "";
  const emoji = `:${ev.reaction}:`;
  const text = T(`${who} 给你的消息${said ? `「${said}」` : ""}点了 ${emoji}`, `${who} reacted ${emoji} to your message${said ? ` "${said}"` : ""}`);
  const chan = info.name ? `#${info.name}` : T("频道", "channel");
  const place = ck === "im" ? T("私聊", "DM") : ck === "mpim" ? T("群私聊", "group DM") : key === channel ? chan : T(`${chan} 的消息列`, `${chan} thread`);
  const replyThread = key === channel ? undefined : key.slice(channel.length + 1);
  out({
    type: "event",
    event: {
      id: `slack-me:${channel}:${item.ts}:${ev.user}:${ev.reaction}`,
      kind: "reaction",
      key,
      actor: ev.user,
      title: text.slice(0, 100),
      text,
      url: `${ws_.url}/archives/${channel}/p${item.ts.replace(".", "")}`,
      data: { channel, channelType: ck, place, user: ev.user, userName: who, reaction: ev.reaction, ts: item.ts, threadTs: replyThread, text: msg?.text ?? "", workspace: ws_.url },
      reply: { kind: "slack-me.send", data: { channel, threadTs: replyThread, takesFiles: true } },
    },
  });
}

// The conversation's last few messages before ts (its thread's, or the DM's), oldest first, as Gerdr's chat sources
// hand them on (data.context, docs/dev/EVENTS.md in gerdr): { who, me, text, at }. Two days back at most: older
// talk is another conversation.
const CONTEXT = 8;
async function before(channel, ts, threadTs) {
  const oldest = String(Number(ts) - 2 * 86400);
  const j =
    threadTs && threadTs !== ts
      ? await api("conversations.replies", { channel, ts: threadTs, latest: ts, inclusive: "false", limit: "50" })
      : await api("conversations.history", { channel, latest: ts, oldest, inclusive: "false", limit: String(CONTEXT) });
  const msgs = (j.messages ?? [])
    .filter((m) => m.ts !== ts && Number(m.ts) < Number(ts) && Number(m.ts) >= Number(oldest) && (m.text || m.files?.length || m.attachments?.some((a) => a.is_share)))
    .sort((a, b) => Number(a.ts) - Number(b.ts))
    .slice(-CONTEXT);
  const out = [];
  for (const m of msgs) {
    const mine = m.user === me;
    const name = m.bot_id && !m.user ? m.username || "bot" : await nameOf(m.user);
    const sh = await withShared(m.text, m);
    const text = (await readable(sh.text)).slice(0, 600) + (sh.files.length ? T(` [附件：${sh.files.map((f) => f.name).join("、")}]`, ` [attachments: ${sh.files.map((f) => f.name).join(", ")}]`) : "");
    out.push({ who: name, me: mine, text, at: Math.round(Number(m.ts) * 1000) });
  }
  return out;
}

// A forwarded message ("Forward" / share in Slack) comes with empty text: what was said, and its files, are in
// attachments marked is_share (2026-11-25: a colleague's forwarded request with a screenshot reached the agent as an
// empty DM, and it turned it down). Link previews are attachments too, without is_share, and stay out.
async function withShared(text, m) {
  let all = text ?? "";
  const files = [...(m.files ?? [])];
  for (const a of m.attachments ?? []) {
    if (!a.is_share) continue;
    const who = a.author_name || a.author_subname || (a.author_id ? await nameOf(a.author_id) : "");
    const body = (a.text || a.fallback || "").trim();
    const quoted = body ? body.split("\n").map((l) => `> ${l}`).join("\n") : "";
    all += `${all ? "\n\n" : ""}${T(`[转发了 ${who || "别人"} 的消息]`, `[forwarded a message from ${who || "someone"}]`)}${quoted ? `\n${quoted}` : ""}`;
    files.push(...(a.files ?? []));
  }
  return { text: all, files };
}

// One message as Slack stores it: a thread reply only shows up under its thread, anything else in the history
async function fullMessage(channel, ts, threadTs) {
  const j =
    threadTs && threadTs !== ts
      ? await api("conversations.replies", { channel, ts: threadTs, oldest: ts, latest: ts, inclusive: "true", limit: "5" })
      : await api("conversations.history", { channel, oldest: ts, latest: ts, inclusive: "true", limit: "1" });
  return (j.messages ?? []).find((m) => m.ts === ts) ?? null;
}

async function download(ev) {
  const max = Number(settings.maxFileMB ?? 20) * 1024 * 1024;
  if (!ev.files?.length) return [];
  const got = [];
  for (const f of ev.files) {
    const item = { name: f.name, mimetype: f.mimetype, size: f.size };
    if (!max) got.push({ ...item, error: T("没开下载", "downloads off") });
    else if (f.size > max) got.push({ ...item, error: T(`超过 ${settings.maxFileMB} MB`, `over ${settings.maxFileMB} MB`) });
    else {
      try {
        const r = await fetch(f.url_private_download || f.url_private, { headers: { Authorization: `Bearer ${ws_.token}`, Cookie: ws_.cookie } });
        // A session Slack doesn't accept here gets its sign-in page with 200, not an error
        if (!r.ok || (r.headers.get("content-type") ?? "").startsWith("text/html")) throw new Error(T("下不了", "couldn't download"));
        const dir = path.join(DATA, "files", ev.channel, ev.ts);
        await mkdir(dir, { recursive: true });
        const p = path.join(dir, path.basename(f.name || f.id));
        await writeFile(p, Buffer.from(await r.arrayBuffer()));
        got.push({ ...item, path: p });
      } catch (e) {
        got.push({ ...item, error: e.message });
      }
    }
  }
  return got;
}

// ---- events → Slack ----

// { kind: "slack-me.send", data: { channel, threadTs?, text } }: posted as you, by slackctl
// { ..., data: { ..., text, footer } }: text ends with the footer as its last paragraph; drawn as small grey text instead
// { ..., data: { ..., text, files: ["/abs/a.png"] } }: the files of this computer posted with the text, as one message
// (events say so in their reply address: takesFiles, so a sender doesn't hand files to a source that would drop them)
// { ..., data: { to, text } }: a conversation no event came from yet (a colleague an agent writes to first), named the
// way people and agents have it — see target()
// { ..., data: { channel, ts, react } }: an emoji reaction ("white_check_mark") on message ts instead, as you; the
// text is posted only when the reaction can't be added
async function onGerdrEvent(e) {
  if (e.kind !== "slack-me.send") return;
  // Every event gets its receipt ("receipts": true in addon.json): whoever sent it (the Superagent's 发送 button, an
  // agent's send_message) waits for it instead of showing "sent" the moment it emitted (2026-12-18: a post that
  // failed and one that went out minutes late both looked sent)
  let r;
  try {
    r = await deliver(e);
  } catch (err) {
    r = { error: err.message };
  }
  if (r.error) status(T(`发不出去：${r.error}`, `Couldn't send: ${r.error}`));
  if (e.id) out({ type: "handled", event: e.id, ...(r.error ? { error: r.error } : {}), ...(r.data ? { data: r.data } : {}) });
}

// Sends one slack-me.send: { data } once it is in Slack (where: channel, ts, link), { error } when it isn't.
async function deliver(e) {
  const d = { ...(e.data ?? {}) };
  if (!d.channel && d.to) {
    try {
      Object.assign(d, await target(String(d.to)));
    } catch (err) {
      log("send: can't tell where", d.to, err.message);
      return { error: T(`不知道「${d.to}」是哪个对话（${err.message}）`, `no conversation "${d.to}" (${err.message})`) };
    }
  }
  if (d.react && d.channel && d.ts) {
    const args = ["message", "react", "add", String(d.channel), String(d.ts), String(d.react)];
    if (ws_) args.unshift("--workspace", ws_.url);
    try {
      await slackctl(args);
      return { data: { channel: String(d.channel), reacted: String(d.react) } };
    } catch (err) {
      if (/already_reacted/.test(err.message)) return { data: { channel: String(d.channel), reacted: String(d.react) } };
      log("react failed, posting the text", err.message);
    }
  }
  if (!d.channel || !d.text) {
    log("slack-me.send without channel / text, from", e.source);
    return { error: T("没有说发到哪个对话、发什么", "no conversation or no text") };
  }
  const channel = String(d.channel);
  const threadTs = d.threadTs ? String(d.threadTs) : undefined;
  const text = await mentions(String(d.text), channel, threadTs);
  // Uploaded before the text is posted: a file that can't be read or uploaded leaves nothing in the conversation
  let files = [];
  if (Array.isArray(d.files) && d.files.length) {
    try {
      files = await uploadAll(d.files.map(String));
    } catch (err) {
      log("upload failed", err.message);
      return { error: err.message };
    }
  }
  const args = ["message", "send", channel, slackMarks(text)];
  if (threadTs) args.push("--thread-ts", threadTs);
  if (ws_) args.unshift("--workspace", ws_.url);
  // A post that failed on a slow network (slackctl gave up awaiting Slack's headers, 2026-12-18) is tried again,
  // after checking it didn't land anyway: such a timeout may still have posted it
  const since = Date.now() / 1000 - 2;
  for (let attempt = 1; ; attempt++) {
    try {
      justSent.set(channel, Date.now());
      const posted = files.length ? await postFiles(files, channel, threadTs, text, since, d.footer) : (await postWithFooter(d, text)) || parseSent(await slackctl(args));
      justSent.set(channel, Date.now());
      return { data: { ...where(channel, threadTs, posted?.ts), ...(files.length ? { files: files.length } : {}) } };
    } catch (err) {
      log(`send failed (attempt ${attempt})`, err.message);
      if (attempt >= 3) return { error: err.message };
      await new Promise((r) => setTimeout(r, attempt * 10_000));
      const ts = await landed(channel, threadTs, since, files[0]?.id);
      if (ts) {
        log("it went out after all");
        return { data: { ...where(channel, threadTs, ts), ...(files.length ? { files: files.length } : {}) } };
      }
    }
  }
}

// Files handed to Slack but shown nowhere yet: [{ id, title }]. Each is tried twice; repeating it posts nothing.
async function uploadAll(paths) {
  if (!ws_) throw new Error(T("还没连上 Slack", "not connected to Slack yet"));
  const got = [];
  for (const p of paths) {
    const file = p.replace(/^~(?=\/)/, os.homedir());
    const name = path.basename(file);
    const st = await stat(file).catch(() => null);
    if (!st?.isFile()) throw new Error(T(`找不到文件 ${file}`, `no file ${file}`));
    if (!st.size) throw new Error(T(`文件是空的：${file}`, `the file is empty: ${file}`));
    const body = await readFile(file);
    for (let attempt = 1; ; attempt++) {
      try {
        const u = await api("files.getUploadURLExternal", { filename: name, length: String(body.length) });
        const r = await fetch(u.upload_url, { method: "POST", body, signal: AbortSignal.timeout(60_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        got.push({ id: u.file_id, title: name });
        break;
      } catch (err) {
        if (attempt >= 2) throw new Error(T(`${name} 传不上去：${err.message}`, `couldn't upload ${name}: ${err.message}`));
        log(`upload of ${name} failed (attempt ${attempt})`, err.message);
      }
    }
  }
  return got;
}

// The uploaded files and the text as one message: { ts } (Slack posts it a moment after it answers, and its answer
// has no ts, so the conversation is looked at for it). With a footer the words go as blocks, as postWithFooter's: this
// call takes either a comment or blocks. slackctl's `file upload` posts one message per file, hence not through it.
async function postFiles(files, channel, threadTs, text, since, footer) {
  const post = (words) =>
    api("files.completeUploadExternal", { files: JSON.stringify(files), channel_id: channel, ...words, ...(threadTs ? { thread_ts: threadTs } : {}) });
  const f = footerBlocks(text, footer);
  try {
    await post(f ? { blocks: JSON.stringify(f.blocks) } : { initial_comment: slackMarks(text) });
  } catch (err) {
    // As postWithFooter: only when Slack itself refused the blocks, since otherwise it may have gone out
    if (!f || !/^files\.completeUploadExternal: (?!HTTP)/.test(err.message)) throw err;
    log("posting files with a footer refused, sending it as text", err.message);
    await post({ initial_comment: slackMarks(text) });
  }
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const ts = await landed(channel, threadTs, since, files[0].id);
    if (ts) return { ts };
  }
  return {};
}

// slackctl message send prints the posted message as JSON: its ts, when it can be read
function parseSent(stdout) {
  try {
    const j = JSON.parse(stdout);
    return { ts: j.ts ?? j.message?.ts };
  } catch {
    return {};
  }
}

// Where a message went, for its receipt: the link opens it in Slack (its thread's view for a reply)
function where(channel, threadTs, ts) {
  const w = { channel, ...(threadTs ? { threadTs } : {}), ...(ts ? { ts: String(ts) } : {}) };
  if (ts && ws_) w.link = `${ws_.url}/archives/${channel}/p${String(ts).replace(".", "")}${threadTs ? `?thread_ts=${threadTs}` : ""}`;
  return w;
}

// The ts of a message of mine that reached the conversation since `since` (unix seconds), "" when none. Unsure
// (couldn't ask) counts as none: a duplicate is better than a request that silently never arrives. file: the one with
// this uploaded file.
async function landed(channel, threadTs, since, file) {
  if (!ws_ || !me) return "";
  try {
    const j = threadTs
      ? await api("conversations.replies", { channel, ts: threadTs, oldest: String(since), limit: "50" })
      : await api("conversations.history", { channel, oldest: String(since), limit: "50" });
    return (j.messages ?? []).find((m) => m.user === me && +m.ts >= since && m.ts !== threadTs && (!file || (m.files ?? []).some((f) => f.id === file)))?.ts ?? "";
  } catch (err) {
    log("send: couldn't check whether it went out", err.message);
    return "";
  }
}

// text as blocks, the footer that ends it as Slack's context line; undefined without one, or over a section's 3000 characters
function footerBlocks(text, foot) {
  const footer = String(foot ?? "").trim();
  if (!footer || !text.endsWith(footer)) return undefined;
  const body = slackMarks(text.slice(0, -footer.length).trimEnd());
  if (!body || body.length > 3000) return undefined;
  return {
    body,
    blocks: [
      // expand: without it Slack folds a longer section behind "Show more"
      { type: "section", expand: true, text: { type: "mrkdwn", text: body } },
      { type: "context", elements: [{ type: "plain_text", text: footer }] },
    ],
  };
}

// The footer as Slack's context line (small, grey) under the message: { ts } once posted. False = not posted, the caller sends the text as
// it is, the footer its last line: no footer, a text over a section block's 3000 characters, or Slack refused the
// blocks. A request that failed without Slack's answer throws instead, since the message may have gone out.
async function postWithFooter(d, text) {
  const f = ws_ && footerBlocks(text, d.footer);
  if (!f) return false;
  const { body, blocks } = f;
  try {
    const j = await api("chat.postMessage", { channel: String(d.channel), text: body, blocks: JSON.stringify(blocks), ...(d.threadTs ? { thread_ts: String(d.threadTs) } : {}) });
    return { ts: j.ts };
  } catch (err) {
    if (!/^chat\.postMessage: (?!HTTP)/.test(err.message)) throw err;
    log("posting with a footer refused, sending it as text", err.message);
    return false;
  }
}

// Agents read mentions as "@Clark (Ran Ya)" (readable() turns <@U…> into names) and write them back that way, which
// Slack posts as plain text that notifies nobody (2026-12-04). So "@<name>" of someone known — anyone whose name was
// looked up, plus the people in the thread / recent channel talk it goes to — becomes <@U…> again, longest name first
// ("@Clark (Ran Ya)" before "@Clark"). <@U…> written by the agent passes through as it is.
async function mentions(text, channel, threadTs) {
  // Only "@name" needs looking up: "<@U…>" and e-mail addresses don't
  if (!/(^|[^<\w])@[^\s<]/.test(text) || !ws_) return text;
  try {
    const j = threadTs
      ? await api("conversations.replies", { channel, ts: threadTs, limit: "200" })
      : await api("conversations.history", { channel, limit: "50" });
    const users = new Set((j.messages ?? []).flatMap((m) => [m.user, ...[...(m.text ?? "").matchAll(/<@([UW][A-Z0-9]+)/g)].map((x) => x[1])]));
    await Promise.all([...users].filter(Boolean).map(nameOf));
  } catch (err) {
    log("mentions: couldn't read who is there", err.message);
  }
  for (const [id, n] of names) if (n && n !== id && !byName.has(n)) byName.set(n, id);
  const all = [...byName.keys()].sort((a, b) => b.length - a.length);
  if (!all.length) return text;
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^<\\w])@(${all.map(esc).join("|")})(?![\\w])`, "g");
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(re, (_, pre, n) => `${pre}<@${byName.get(n)}>`)))
    .join("");
}

// Where `to` means: a message link (its thread: thread_ts when it has one, else the message itself), an event id
// (slack-me:C0…:<ts>, a thread), a key as events carry it (C0…/<ts>), a DM / group DM / channel id, or a member id
// (U0…, its DM opened first). The same names wait_for and the panels' conversations take, so an agent writes one
// thing to send and to wait on the answer.
async function target(to) {
  const s = to.trim();
  // A message in a DM / group DM names the conversation, not a thread to open under it: only a channel's goes in a thread
  const thread = (channel, ts) => (/^[DG]/.test(channel) ? undefined : ts);
  const link = /\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(s);
  if (link) return { channel: link[1], threadTs: /[?&]thread_ts=(\d+\.\d+)/.exec(s)?.[1] ?? thread(link[1], `${link[2]}.${link[3]}`) };
  const ev = /^[\w-]+:([A-Z0-9]+):(\d+\.\d+)$/.exec(s);
  if (ev) return { channel: ev[1], threadTs: thread(ev[1], ev[2]) };
  const key = /^([CDG][A-Z0-9]+)(?:\/(\d+\.\d+))?$/.exec(s);
  if (key) return { channel: key[1], threadTs: key[2] };
  if (/^[UW][A-Z0-9]+$/.test(s)) {
    if (!ws_) throw new Error(T("还没连上 Slack", "not connected to Slack yet"));
    const j = await api("conversations.open", { users: s });
    if (!j.channel?.id) throw new Error("conversations.open: no channel");
    return { channel: j.channel.id };
  }
  throw new Error(T("要消息链接、事件 id、频道 / 私信 id 或成员 id（U0…）", "want a message link, event id, channel / DM id or member id (U0…)"));
}

// Slack's mrkdwn only takes *bold* / ~strike~ when the marks sit next to a space or ASCII punctuation: next to
// Chinese ("点*粗*：") they stay as literal asterisks, which is how agents' replies went out (measured 2026-11-26).
// A zero-width space between the mark and such a neighbour makes Slack see the boundary (bold, strike, italic all
// checked). Markdown's **bold** / ~~strike~~, which agents also write, become Slack's single marks. Code (``` blocks
// and `spans`) is left alone.
const ZW = "​";
const MARK = /(?<![A-Za-z0-9*~])(\*\*|~~|\*|~)(?![\s*~])(.*?[^\s*~])\1(?![*~])/g;
function slackMarks(text) {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part.replace(MARK, (all, mark, body, at, s) => {
            const m = mark[0];
            const before = at > 0 && !/\s/.test(s[at - 1]) ? ZW : "";
            const end = at + all.length;
            const after = end < s.length && !/\s/.test(s[end]) ? ZW : "";
            return `${before}${m}${body}${m}${after}`;
          }),
    )
    .join("");
}

// ---- Gerdr ----

let gotSettings = false;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.type === "hello") {
    if (m.lang) zh = m.lang === "zh";
  } else if (m.type === "settings") {
    const prev = settings;
    const first = !gotSettings;
    gotSettings = true;
    settings = m.settings ?? {};
    // smallChannel / threads / afterMe decide listen's flags (on: every channel message has to come through)
    if (first || prev.workspace !== settings.workspace || prev.slackctl !== settings.slackctl || needAll() !== needAll(prev)) {
      stopListen();
      backoff = 1000;
      (first ? loadInvolved() : Promise.resolve()).then(connect);
    }
  } else if (m.type === "event" && m.event) {
    onGerdrEvent(m.event).catch((e) => log("send failed", e.message));
  }
});
rl.on("close", () => {
  stopping = true;
  clearTimeout(reconnectTimer);
  stopListen();
  setTimeout(() => process.exit(0), 300);
});

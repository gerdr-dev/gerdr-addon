// Email → Gerdr events, and email.send events → email. No dependencies: IMAP, SMTP and MIME are done here with
// node:tls, because an add-on service can't count on npm packages being installed.
//
// Receiving: one IMAP connection to the inbox, IDLE while waiting (polling where the server has no IDLE). New mail is
// found by UID: the highest UID seen is kept per account + folder + UIDVALIDITY in $GERDR_ADDON_DATA, so mail that came
// while Gerdr was down is caught up on the next start, and the first start doesn't turn the whole inbox into events.
// Mail is fetched with BODY.PEEK, so it stays unread for the person.
//
// Sending: SMTP with the same address and password (implicit TLS on 465, STARTTLS elsewhere). A reply carries
// In-Reply-To / References, so it lands in the same thread in the other person's mail client, and a copy is APPENDed to
// the Sent folder where the server doesn't keep one itself (Gmail does).
//
// Servers: worked out from the address — known domains, then the domain's MX records (Google Workspace, Feishu / Lark
// mail, Alibaba / Tencent enterprise mail…), then Mozilla's autoconfig, then imap.<domain>. Settings may override.
//
// Talks to Gerdr in JSON lines: stdin gets hello / settings / event, stdout sends status / event.

import { createInterface } from "node:readline";
import tls from "node:tls";
import net from "node:net";
import dns from "node:dns/promises";
import crypto from "node:crypto";
import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DATA = process.env.GERDR_ADDON_DATA || process.cwd();
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let lastStatus = "";
const status = (text) => {
  lastStatus = text;
  out({ type: "status", text });
};
const log = (...a) => console.error(new Date().toISOString(), ...a);

let zh = /^zh/i.test(process.env.GERDR_LANG || process.env.LANG || "zh");
const T = (z, e) => (zh ? z : e);

const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------
// Servers

// imap / smtp: [host, port]; port 993 / 465 are implicit TLS, anything else STARTTLS.
const PROVIDERS = [
  {
    id: "gmail",
    label: "Gmail",
    domains: /^(gmail|googlemail)\.com$/,
    mx: /(^|\.)(google|googlemail)\.com$/,
    imap: ["imap.gmail.com", 993],
    smtp: ["smtp.gmail.com", 465],
    keepsSent: true, // Gmail files mail sent over SMTP in Sent by itself
    authHint: () =>
      T(
        "Gmail 要用「应用专用密码」：Google 账号开两步验证后，在 https://myaccount.google.com/apppasswords 生成一个，填那 16 位（不是登录密码）",
        "Gmail needs an app password: with 2-Step Verification on, create one at https://myaccount.google.com/apppasswords and use those 16 letters (not your sign-in password)",
      ),
  },
  {
    id: "feishu",
    label: T("飞书邮箱", "Feishu Mail"),
    mx: /(^|\.)feishu\.cn$/,
    imap: ["imap.feishu.cn", 993],
    smtp: ["smtp.feishu.cn", 465],
    authHint: () =>
      T(
        "飞书邮箱要用「第三方客户端专用密码」：飞书邮箱 → 设置 → 第三方邮件客户端，开启 IMAP/SMTP 后生成（管理员要允许）",
        "Feishu Mail needs a client password: Mail → Settings → Third-party email clients, turn IMAP/SMTP on and create one (your admin must allow it)",
      ),
  },
  {
    id: "lark",
    label: "Lark Mail",
    mx: /(^|\.)(larksuite|larkoffice)\.com$/,
    imap: ["imap.larksuite.com", 993],
    smtp: ["smtp.larksuite.com", 465],
    authHint: () =>
      T(
        "Lark 邮箱要用「第三方客户端专用密码」：Mail → Settings → Third-party email clients 里生成",
        "Lark Mail needs a client password: Mail → Settings → Third-party email clients, turn IMAP/SMTP on and create one",
      ),
  },
  {
    id: "aliyun",
    label: T("阿里企业邮箱", "Alibaba Mail"),
    mx: /(^|\.)(mxhichina\.com|qiye\.aliyun\.com)$/,
    imap: ["imap.qiye.aliyun.com", 993],
    smtp: ["smtp.qiye.aliyun.com", 465],
    authHint: () =>
      T(
        "阿里企业邮箱：网页版 → 设置 → 账户 → 客户端设置里打开 IMAP/SMTP；开了「三方客户端安全密码」时要填那个密码",
        "Alibaba Mail: turn IMAP/SMTP on in the web mail's settings; if third-party client passwords are on, use one of those",
      ),
  },
  {
    id: "exmail",
    label: T("腾讯企业邮", "Tencent Exmail"),
    mx: /(^|\.)(exmail\.qq\.com|mxbiz\d*\.qq\.com)$/,
    imap: ["imap.exmail.qq.com", 993],
    smtp: ["smtp.exmail.qq.com", 465],
    authHint: () =>
      T(
        "腾讯企业邮：网页版 → 设置 → 客户端设置开启 IMAP/SMTP；开了微信绑定的安全登录时要用「客户端专用密码」",
        "Tencent Exmail: turn IMAP/SMTP on in client settings; with secure login on, use a client-specific password",
      ),
  },
  {
    id: "qq",
    label: "QQ Mail",
    domains: /^(qq|foxmail|vip\.qq)\.com$/,
    imap: ["imap.qq.com", 993],
    smtp: ["smtp.qq.com", 465],
    authHint: () =>
      T("QQ 邮箱要用「授权码」：设置 → 账号 → 开启 IMAP/SMTP 服务后生成", "QQ Mail needs an authorization code: Settings → Account → IMAP/SMTP"),
  },
  {
    id: "netease",
    label: T("网易邮箱", "NetEase Mail"),
    domains: /^(163|126|yeah)\.net$|^(163|126)\.com$/,
    imapFor: (d) => [`imap.${d}`, 993],
    smtpFor: (d) => [`smtp.${d}`, 465],
    authHint: () =>
      T("网易邮箱要用「授权码」：设置 → POP3/SMTP/IMAP 开启后生成", "NetEase Mail needs an authorization code: Settings → POP3/SMTP/IMAP"),
  },
  {
    id: "netease-qiye",
    label: T("网易企业邮", "NetEase Qiye"),
    mx: /(^|\.)qiye\.163\.com$/,
    imap: ["imap.qiye.163.com", 993],
    smtp: ["smtp.qiye.163.com", 465],
  },
  {
    id: "icloud",
    label: "iCloud",
    domains: /^(icloud|me|mac)\.com$/,
    imap: ["imap.mail.me.com", 993],
    smtp: ["smtp.mail.me.com", 587],
    keepsSent: true,
    authHint: () =>
      T("iCloud 要用 App 专用密码：在 https://account.apple.com 的「App 专用密码」里生成", "iCloud needs an app-specific password from https://account.apple.com"),
  },
  {
    id: "yahoo",
    label: "Yahoo",
    domains: /^(yahoo|ymail)\.com$/,
    imap: ["imap.mail.yahoo.com", 993],
    smtp: ["smtp.mail.yahoo.com", 465],
    keepsSent: true,
    authHint: () => T("Yahoo 要用 App password（账号安全设置里生成）", "Yahoo needs an app password from Account Security"),
  },
  {
    id: "zoho",
    label: "Zoho",
    mx: /(^|\.)zoho\.(com|eu|in|com\.cn)$/,
    imap: ["imap.zoho.com", 993],
    smtp: ["smtp.zoho.com", 465],
  },
  {
    id: "outlook",
    label: "Outlook",
    domains: /^(outlook|hotmail|live|msn)\.[a-z.]+$/,
    mx: /(^|\.)(protection\.outlook\.com|outlook\.com)$/,
    unsupported: () =>
      T(
        "Outlook / Microsoft 365 已经不让用密码登录 IMAP（只能 OAuth），这个插件还不支持",
        "Outlook / Microsoft 365 no longer allow IMAP with a password (OAuth only), which this add-on doesn't support yet",
      ),
  },
];

function hostPort(s, defPort) {
  s = String(s || "").trim();
  if (!s) return null;
  const m = /^(.+?)(?::(\d+))?$/.exec(s);
  return [m[1], Number(m[2]) || defPort];
}

async function lookupMx(domain) {
  try {
    const recs = await dns.resolveMx(domain);
    return recs.sort((a, b) => a.priority - b.priority).map((r) => r.exchange.toLowerCase().replace(/\.$/, ""));
  } catch {
    return [];
  }
}

// Mozilla's autoconfig format, served by the domain itself or by Thunderbird's ISPDB.
async function autoconfig(domain, email) {
  const urls = [
    `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(email)}`,
    `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`,
    `https://autoconfig.thunderbird.net/v1.1/${domain}`,
  ];
  for (const url of urls) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!r.ok) continue;
      const xml = await r.text();
      const pick = (tag, type) => {
        const re = new RegExp(`<${tag}[^>]*type="${type}"[^>]*>([\\s\\S]*?)</${tag}>`, "gi");
        for (const m of xml.matchAll(re)) {
          const body = m[1];
          const get = (k) => (new RegExp(`<${k}>([^<]*)</${k}>`, "i").exec(body) || [])[1]?.trim() || "";
          const host = get("hostname");
          const port = Number(get("port"));
          const sock = get("socketType").toUpperCase();
          if (host && port && (sock === "SSL" || sock === "STARTTLS")) return { host, port, user: get("username") };
        }
        return null;
      };
      const imap = pick("incomingServer", "imap");
      const smtp = pick("outgoingServer", "smtp");
      if (imap) return { imap, smtp };
    } catch {}
  }
  return null;
}

function fillUser(tpl, email) {
  if (!tpl) return email;
  const [local, domain] = email.split("@");
  return tpl.replace(/%EMAILADDRESS%/g, email).replace(/%EMAILLOCALPART%/g, local).replace(/%EMAILDOMAIN%/g, domain);
}

// → { provider, label, imap: {host, port}, smtp: {host, port}, user, keepsSent, authHint }
async function resolveServers(s) {
  const email = s.email.trim();
  const domain = email.split("@")[1].toLowerCase();
  let p = PROVIDERS.find((x) => x.domains?.test(domain));
  let mx = [];
  if (!p) {
    mx = await lookupMx(domain);
    p = PROVIDERS.find((x) => x.mx && mx.some((h) => x.mx.test(h)));
  }
  let imap, smtp, user = email;
  if (p) {
    imap = p.imap || p.imapFor?.(domain);
    smtp = p.smtp || p.smtpFor?.(domain);
  }
  const ovImap = hostPort(s.imapServer, 993);
  const ovSmtp = hostPort(s.smtpServer, 465);
  if (p?.unsupported && !ovImap) throw Object.assign(new Error(p.unsupported()), { permanent: true });
  if (!ovImap && !imap) {
    const ac = (await autoconfig(domain, email)) || (mx[0] ? await autoconfig(mx[0].split(".").slice(-2).join("."), email) : null);
    if (ac) {
      imap = [ac.imap.host, ac.imap.port];
      if (ac.smtp) smtp = [ac.smtp.host, ac.smtp.port];
      user = fillUser(ac.imap.user, email);
    }
  }
  imap = ovImap || imap || [`imap.${domain}`, 993];
  smtp = ovSmtp || smtp || [`smtp.${domain}`, 465];
  if (s.username?.trim()) user = s.username.trim();
  return {
    provider: p?.id || "",
    label: p?.label || domain,
    imap: { host: imap[0], port: imap[1] },
    smtp: { host: smtp[0], port: smtp[1] },
    user,
    keepsSent: Boolean(p?.keepsSent),
    authHint: p?.authHint?.() || T("检查密码，并确认邮箱开了 IMAP / SMTP（很多邮箱要用单独的客户端密码或授权码，不是登录密码）", "Check the password and that IMAP / SMTP is on (many providers need a separate app password, not your sign-in password)"),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Sockets

function openSocket({ host, port }, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const secure = port === 993 || port === 465;
    const sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    const t = setTimeout(() => {
      sock.destroy();
      reject(new Error(T(`连不上 ${host}:${port}（超时）`, `Couldn't reach ${host}:${port} (timed out)`)));
    }, timeoutMs);
    sock.once(secure ? "secureConnect" : "connect", () => {
      clearTimeout(t);
      sock.setKeepAlive(true, 60_000);
      resolve(sock);
    });
    sock.once("error", (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

function upgradeTLS(sock, host) {
  return new Promise((resolve, reject) => {
    sock.removeAllListeners("data");
    const s = tls.connect({ socket: sock, servername: host }, () => resolve(s));
    s.once("error", reject);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// IMAP

class ImapError extends Error {}

class Imap {
  constructor(host) {
    this.host = host;
    this.n = 0;
    this.pending = null;
    this.queue = Promise.resolve();
    this.cur = { text: "", lits: [] };
    this.need = 0;
    this.buf = Buffer.alloc(0);
    this.onUntagged = null;
    this.closed = false;
    this.caps = new Set();
  }

  static async connect(server) {
    const c = new Imap(server.host);
    c.attach(await openSocket(server));
    const greeting = await c.next();
    if (!/^\* (OK|PREAUTH)/i.test(greeting.text)) throw new Error(`IMAP: ${greeting.text}`);
    c.readCaps(greeting.text);
    if (!(server.port === 993)) {
      if (!c.caps.size) await c.capability();
      if (!c.caps.has("STARTTLS")) throw new Error(T(`${server.host} 不支持加密连接（STARTTLS）`, `${server.host} offers no STARTTLS`));
      await c.cmd("STARTTLS");
      c.attach(await upgradeTLS(c.sock, server.host));
      c.caps.clear();
    }
    return c;
  }

  attach(sock) {
    this.sock = sock;
    sock.on("data", (d) => this.onData(d));
    sock.on("close", () => this.fail(new Error(T("连接断了", "Connection closed"))));
    sock.on("error", (e) => this.fail(e));
  }

  fail(err, keepSocket = false) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.dog);
    const p = this.pending;
    this.pending = null;
    p?.reject(err);
    this.waitNext?.reject(err);
    this.waitNext = null;
    this.onClose?.(err);
    if (!keepSocket) this.sock?.destroy();
  }

  close() {
    if (this.closed) return;
    try {
      if (!this.idling) this.sock.write(`Z LOGOUT\r\n`);
    } catch {}
    const s = this.sock;
    setTimeout(() => s.destroy(), 500).unref();
    this.fail(new Error(T("连接已关闭", "Connection closed")), true);
  }

  // A server that stops answering mid-command (a dropped connection the OS hasn't noticed) is given up on.
  arm(ms = 90_000) {
    clearTimeout(this.dog);
    this.dog = setTimeout(() => this.fail(new Error(T("服务器没回应", "Server stopped responding"))), ms);
  }

  write(s) {
    this.arm();
    this.sock.write(s);
  }

  onData(chunk) {
    clearTimeout(this.dog);
    if (this.pending && !this.idling) this.arm();
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.need > 0) {
        if (this.buf.length < this.need) return;
        this.cur.lits.push(this.buf.subarray(0, this.need));
        this.buf = this.buf.subarray(this.need);
        this.need = 0;
        continue;
      }
      const i = this.buf.indexOf("\r\n");
      if (i < 0) return;
      const line = this.buf.subarray(0, i).toString("utf8");
      this.buf = this.buf.subarray(i + 2);
      this.cur.text += line;
      const m = /\{(\d+)\+?\}$/.exec(line);
      if (m) {
        this.need = Number(m[1]);
        if (this.need === 0) this.cur.lits.push(Buffer.alloc(0));
        continue;
      }
      const resp = this.cur;
      this.cur = { text: "", lits: [] };
      this.dispatch(resp);
    }
  }

  dispatch(r) {
    if (this.waitNext) {
      const w = this.waitNext;
      this.waitNext = null;
      w.resolve(r);
      return;
    }
    if (r.text.startsWith("+")) {
      this.pending?.onCont?.(r);
      return;
    }
    if (r.text.startsWith("* ")) {
      this.readCaps(r.text);
      this.pending?.untagged.push(r);
      this.onUntagged?.(r);
      return;
    }
    const p = this.pending;
    const m = /^(\S+) (OK|NO|BAD)\b ?(.*)$/i.exec(r.text);
    if (!p || !m || m[1] !== p.tag) return;
    this.pending = null;
    clearTimeout(this.dog);
    this.readCaps(r.text);
    if (m[2].toUpperCase() === "OK") p.resolve({ text: m[3], untagged: p.untagged });
    else p.reject(Object.assign(new ImapError(m[3] || m[2]), { imapStatus: m[2].toUpperCase() }));
  }

  next() {
    return new Promise((resolve, reject) => {
      this.waitNext = { resolve, reject };
      this.arm(30_000);
    });
  }

  readCaps(text) {
    // "* CAPABILITY …" or a "[CAPABILITY …]" response code; not a tagged "OK CAPABILITY completed".
    const m = /^\* CAPABILITY (.*)$/i.exec(text) || /\[CAPABILITY ([^\]]*)\]/i.exec(text);
    if (!m) return;
    this.caps = new Set(m[1].trim().split(/\s+/).map((x) => x.toUpperCase()));
  }

  cmd(line, opts = {}) {
    const run = () =>
      new Promise((resolve, reject) => {
        if (this.closed) return reject(new Error(T("连接断了", "Connection closed")));
        const tag = `A${++this.n}`;
        this.pending = { tag, resolve, reject, untagged: [], onCont: opts.onCont };
        this.write(`${tag} ${line}\r\n`);
      });
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async capability() {
    await this.cmd("CAPABILITY");
  }

  async login(user, pass) {
    if (!this.caps.size) await this.capability();
    if (this.caps.has("AUTH=PLAIN") && this.caps.has("SASL-IR")) {
      const b = Buffer.from(`\0${user}\0${pass}`).toString("base64");
      await this.cmd(`AUTHENTICATE PLAIN ${b}`);
    } else {
      await this.cmd(`LOGIN ${q(user)} ${q(pass)}`);
    }
    await this.capability();
    // NetEase refuses SELECT from clients that don't say who they are (RFC 2971 ID); harmless elsewhere.
    if (this.caps.has("ID")) await this.cmd(`ID ("name" "Gerdr" "version" "1.0" "vendor" "Gerdr")`).catch(() => {});
  }

  async select(box) {
    const r = await this.cmd(`EXAMINE ${q(box)}`);
    const info = { exists: 0, uidValidity: 0, uidNext: 0 };
    for (const u of r.untagged) {
      let m;
      if ((m = /^\* (\d+) EXISTS/i.exec(u.text))) info.exists = Number(m[1]);
      if ((m = /UIDVALIDITY (\d+)/i.exec(u.text))) info.uidValidity = Number(m[1]);
      if ((m = /UIDNEXT (\d+)/i.exec(u.text))) info.uidNext = Number(m[1]);
    }
    return info;
  }

  async searchUids(criteria) {
    const r = await this.cmd(`UID SEARCH ${criteria}`);
    const uids = [];
    for (const u of r.untagged) {
      const m = /^\* SEARCH ?(.*)$/i.exec(u.text);
      if (m) for (const x of m[1].trim().split(/\s+/)) if (x) uids.push(Number(x));
    }
    return uids.sort((a, b) => a - b);
  }

  // → [{uid, size, body}]; body is the first literal of the response (the only one asked for).
  async fetch(uidSet, items) {
    const r = await this.cmd(`UID FETCH ${uidSet} (${items})`);
    const res = [];
    for (const u of r.untagged) {
      if (!/^\* \d+ FETCH/i.test(u.text)) continue;
      const uid = Number((/UID (\d+)/i.exec(u.text) || [])[1]);
      const size = Number((/RFC822\.SIZE (\d+)/i.exec(u.text) || [])[1] || 0);
      res.push({ uid, size, body: u.lits[0] });
    }
    return res;
  }

  // Wait until the mailbox changes or `ms` passes. Ends with the DONE answered, so the next command can go.
  idle(ms) {
    return new Promise((resolve, reject) => {
      let contSeen = false;
      let doneSent = false;
      const finish = () => {
        if (doneSent || this.closed) return;
        if (!contSeen) {
          contSeen = "pending-done";
          return;
        }
        doneSent = true;
        clearTimeout(t);
        this.idling = false;
        this.write("DONE\r\n");
      };
      const t = setTimeout(finish, ms);
      this.stopIdle = finish;
      this.onUntagged = (r) => {
        if (/^\* \d+ (EXISTS|RECENT)/i.test(r.text)) finish();
      };
      this.cmd("IDLE", {
        onCont: () => {
          const wanted = contSeen === "pending-done";
          contSeen = true;
          this.idling = true;
          clearTimeout(this.dog);
          if (wanted) finish();
        },
      }).then(
        () => {
          this.onUntagged = null;
          this.stopIdle = null;
          clearTimeout(t);
          resolve();
        },
        (e) => {
          this.onUntagged = null;
          this.stopIdle = null;
          clearTimeout(t);
          reject(e);
        },
      );
    });
  }

  async append(box, msg) {
    await this.cmd(`APPEND ${q(box)} (\\Seen) {${msg.length}}`, {
      onCont: () => {
        this.sock.write(msg);
        this.write("\r\n");
      },
    });
  }

  async list() {
    const r = await this.cmd(`LIST "" "*"`);
    const boxes = [];
    for (const u of r.untagged) {
      const m = /^\* LIST \(([^)]*)\) (?:"(?:[^"\\]|\\.)*"|NIL) ?(.*)$/i.exec(u.text);
      if (!m) continue;
      let name = m[2].trim();
      if (/^\{\d+\}$/.test(name)) name = u.lits[0]?.toString("utf8") || "";
      else if (name.startsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, "$1");
      boxes.push({ flags: m[1].toLowerCase(), name });
    }
    return boxes;
  }
}

function q(s) {
  return `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// ---------------------------------------------------------------------------------------------------------------
// MIME

const ENT = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", copy: "©", reg: "®", hellip: "…", mdash: "—", ndash: "–", laquo: "«", raquo: "»", middot: "·", zwnj: "", zwj: "" };

function decodeCharset(bytes, cs) {
  let c = String(cs || "utf-8").trim().toLowerCase().replace(/^"|"$/g, "");
  if (/^(gb2312|gbk|gb_2312-80|x-gbk|cp936|euc-cn|hz-gb-2312)$/.test(c)) c = "gb18030";
  if (c === "utf8" || c === "unicode-1-1-utf-8" || c === "unknown-8bit" || c === "x-unknown" || c === "us-ascii" || c === "ascii") c = "utf-8";
  if (c === "ks_c_5601-1987") c = "euc-kr";
  try {
    return new TextDecoder(c).decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function decodeQP(str) {
  const s = str.replace(/=\r?\n/g, "");
  const outb = [];
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "=" && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) {
      outb.push(parseInt(s.substr(i + 1, 2), 16));
      i += 2;
    } else outb.push(s.charCodeAt(i) & 0xff);
  }
  return Buffer.from(outb);
}

// RFC 2047 encoded words; adjacent words of one charset are joined before decoding, since a character may be split.
function decodeWords(s) {
  if (!s || !s.includes("=?")) return s || "";
  s = s.replace(/(\?=)\s+(?==\?)/g, "$1");
  const re = /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g;
  let res = "";
  let last = 0;
  let run = null; // {cs, bytes[]}
  const flush = () => {
    if (run) res += decodeCharset(Buffer.concat(run.bytes), run.cs);
    run = null;
  };
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) {
      flush();
      res += s.slice(last, m.index);
    }
    const cs = m[1].split("*")[0];
    const bytes = m[2].toUpperCase() === "B" ? Buffer.from(m[3], "base64") : decodeQP(m[3].replace(/_/g, " "));
    if (run && run.cs.toLowerCase() === cs.toLowerCase()) run.bytes.push(bytes);
    else {
      flush();
      run = { cs, bytes: [bytes] };
    }
    last = re.lastIndex;
  }
  flush();
  return res + s.slice(last);
}

function decodeHeaderBytes(buf) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return decodeCharset(buf, "gb18030");
  }
}

function parseHeaders(str) {
  const h = {};
  for (const line of str.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    (h[k] ||= []).push(line.slice(i + 1).trim());
  }
  return h;
}

const h1 = (h, k) => (h[k] ? h[k][0] : "");

// "text/plain; charset=utf-8; name*=UTF-8''%E4%B8%AD" → {value, params}, with RFC 2231 continuations joined.
function parseParams(v) {
  const parts = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < v.length; i++) {
    const ch = v[i];
    if (ch === '"' && v[i - 1] !== "\\") inQ = !inQ;
    if (ch === ";" && !inQ) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  const value = parts.shift().trim().toLowerCase();
  const raw = {};
  for (const p of parts) {
    const i = p.indexOf("=");
    if (i < 0) continue;
    const k = p.slice(0, i).trim().toLowerCase();
    let val = p.slice(i + 1).trim();
    if (val.startsWith('"')) val = val.slice(1, -1).replace(/\\(.)/g, "$1");
    raw[k] = val;
  }
  const params = {};
  const cont = {};
  for (const [k, val] of Object.entries(raw)) {
    const m = /^([^*]+)\*(\d+)?(\*)?$/.exec(k);
    if (!m) {
      params[k] = decodeWords(val);
      continue;
    }
    (cont[m[1]] ||= []).push({ n: Number(m[2] || 0), enc: Boolean(m[3]) || (!m[2] && k.endsWith("*")), val });
  }
  for (const [k, pieces] of Object.entries(cont)) {
    pieces.sort((a, b) => a.n - b.n);
    let cs = "utf-8";
    const bytes = [];
    for (const [i, p] of pieces.entries()) {
      let val = p.val;
      if (p.enc && i === 0) {
        const m = /^([^']*)'[^']*'(.*)$/.exec(val);
        if (m) {
          cs = m[1] || cs;
          val = m[2];
        }
      }
      bytes.push(p.enc ? Buffer.from(val.replace(/%([0-9A-Fa-f]{2})/g, (_, x) => String.fromCharCode(parseInt(x, 16))), "latin1") : Buffer.from(val, "latin1"));
    }
    params[k] = decodeCharset(Buffer.concat(bytes), cs);
  }
  return { value, params };
}

function splitMessage(buf) {
  let i = buf.indexOf("\r\n\r\n");
  let sep = 4;
  const j = buf.indexOf("\n\n");
  if (i < 0 || (j >= 0 && j < i)) {
    i = j;
    sep = 2;
  }
  if (i < 0) return { head: buf, body: Buffer.alloc(0) };
  return { head: buf.subarray(0, i), body: buf.subarray(i + sep) };
}

function parsePart(buf, depth = 0) {
  const { head, body } = splitMessage(buf);
  const h = parseHeaders(decodeHeaderBytes(head));
  const ct = parseParams(h1(h, "content-type") || "text/plain");
  const cd = parseParams(h1(h, "content-disposition") || "");
  const cte = (h1(h, "content-transfer-encoding") || "7bit").toLowerCase().trim();
  const node = {
    h,
    type: ct.value || "text/plain",
    charset: ct.params.charset,
    disposition: cd.value,
    filename: cd.params.filename || ct.params.name || "",
    cid: h1(h, "content-id").replace(/[<>]/g, ""),
    children: [],
    content: null,
  };
  if (node.type.startsWith("multipart/") && ct.params.boundary && depth < 20) {
    const delim = "--" + ct.params.boundary;
    const lines = body.toString("latin1").split(/\r?\n/);
    const parts = [];
    let cur = null;
    for (const line of lines) {
      if (line.startsWith(delim)) {
        const rest = line.slice(delim.length);
        if (rest.startsWith("--")) {
          if (cur) parts.push(cur);
          cur = null;
          break;
        }
        if (!rest.trim()) {
          if (cur) parts.push(cur);
          cur = [];
          continue;
        }
      }
      if (cur) cur.push(line);
    }
    if (cur) parts.push(cur);
    node.children = parts.map((p) => parsePart(Buffer.from(p.join("\r\n"), "latin1"), depth + 1));
    return node;
  }
  if (cte === "base64") node.content = Buffer.from(body.toString("latin1").replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  else if (cte === "quoted-printable") node.content = decodeQP(body.toString("latin1"));
  else node.content = body;
  return node;
}

function isAttachment(n) {
  if (n.type.startsWith("multipart/")) return false;
  if (n.disposition === "attachment") return true;
  if ((n.type === "text/plain" || n.type === "text/html") && !n.filename) return false;
  return true;
}

// The readable text (plain preferred over html in an alternative) and the attachments of a parsed message.
function collect(node) {
  const texts = [];
  const atts = [];
  const walk = (n) => {
    if (n.type === "multipart/alternative") {
      const kids = n.children.filter((c) => !isAttachment(c) || c.type.startsWith("multipart/"));
      const pick =
        kids.find((c) => c.type === "text/plain" && c.content?.length) ||
        kids.find((c) => c.type.startsWith("multipart/")) ||
        kids.find((c) => c.type === "text/html") ||
        kids[0];
      if (pick) walk(pick);
      for (const c of n.children) if (c !== pick && isAttachment(c)) atts.push(c);
      return;
    }
    if (n.type.startsWith("multipart/")) {
      for (const c of n.children) walk(c);
      return;
    }
    if (isAttachment(n)) {
      atts.push(n);
      return;
    }
    const s = decodeCharset(n.content || Buffer.alloc(0), n.charset);
    texts.push(n.type === "text/html" ? htmlToText(s) : s);
  };
  walk(node);
  return { text: texts.join("\n\n").replace(/\r\n/g, "\n"), atts };
}

function htmlToText(html) {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (m, href, inner) => {
      const t = inner.replace(/<[^>]+>/g, "").trim();
      return /^https?:/i.test(href) && t && !t.includes(href) && href !== t ? `${t} (${href})` : inner;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|tr|h[1-6]|blockquote|table|ul|ol|pre)>/gi, "\n")
    .replace(/<(p|div|tr|h[1-6]|table)\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]>/gi, "\t")
    .replace(/<[^>]+>/g, "");
  s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(n);
      } catch {
        return m;
      }
    }
    return ENT[e.toLowerCase()] ?? m;
  });
  return s
    .split("\n")
    .map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Cut the quoted history off a reply: what's new is the event's text, the rest goes in data.quoted.
function splitQuoted(text) {
  const lines = text.split("\n");
  const at = (i) => lines[i] ?? "";
  for (let i = 0; i < lines.length; i++) {
    const l = at(i).trim();
    const two = `${l} ${at(i + 1).trim()}`;
    const hit =
      /^on\b.{0,250}\bwrote:$/i.test(l) ||
      /^on\b.{0,250}\bwrote:$/i.test(two) ||
      /^在.{0,250}写道[：:]$/.test(l) ||
      /^在.{0,250}写道[：:]$/.test(two) ||
      /^-{2,}\s*(original message|原始邮件|原始郵件|回复的原邮件)\s*-{2,}/i.test(l) ||
      (/^\*?(发件人|寄件者|from)\s*[:：]/i.test(l) &&
        [1, 2, 3, 4, 5].some((k) => /^\*?(发送时间|日期|时间|sent|date)\s*[:：]/i.test(at(i + k).trim()))) ||
      (l.startsWith(">") && lines.slice(i).every((x) => !x.trim() || x.trim().startsWith(">")));
    if (hit) {
      const main = lines.slice(0, i).join("\n").trim();
      if (!main) break;
      return { main, quoted: lines.slice(i).join("\n").trim() };
    }
  }
  return { main: text.trim(), quoted: "" };
}

// "A <a@x>, \"B, C\" <b@y>, c@z" → [{name, addr}]
function parseAddrs(v) {
  const res = [];
  if (!v) return res;
  const parts = [];
  let cur = "";
  let inQ = false;
  let inA = false;
  for (const ch of v) {
    if (ch === '"') inQ = !inQ;
    else if (ch === "<" && !inQ) inA = true;
    else if (ch === ">" && !inQ) inA = false;
    if ((ch === "," || ch === ";") && !inQ && !inA) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  parts.push(cur);
  for (let p of parts) {
    p = p.trim();
    if (!p) continue;
    const m = /^(.*?)<([^>]+)>\s*$/.exec(p);
    let name = "";
    let addr = p;
    if (m) {
      name = m[1].trim().replace(/^"|"$/g, "").replace(/\\(.)/g, "$1");
      addr = m[2];
    }
    addr = addr.trim();
    if (!addr.includes("@")) continue;
    res.push({ name: decodeWords(name), addr });
  }
  return res;
}

const ids = (v) => (String(v || "").match(/<[^<>\s]+>/g) || []).map((x) => x.slice(1, -1));

// ---------------------------------------------------------------------------------------------------------------
// SMTP

function smtpReader(sock) {
  let buf = "";
  let lines = [];
  const waiters = [];
  const replies = [];
  let err = null;
  const push = (r) => {
    const w = waiters.shift();
    if (w) w.resolve(r);
    else replies.push(r);
  };
  const onData = (d) => {
    buf += d.toString("utf8");
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      lines.push(line);
      if (/^\d{3}( |$)/.test(line)) {
        push({ code: Number(line.slice(0, 3)), lines: lines.map((l) => l.slice(4)), text: lines.join(" ") });
        lines = [];
      }
    }
  };
  const fail = (e) => {
    err = e;
    for (const w of waiters.splice(0)) w.reject(e);
  };
  const bind = (s) => {
    s.on("data", onData);
    s.on("error", fail);
    s.on("close", () => fail(new Error("SMTP connection closed")));
  };
  bind(sock);
  return {
    bind,
    read(ms = 60_000) {
      if (replies.length) return Promise.resolve(replies.shift());
      if (err) return Promise.reject(err);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(T("SMTP 服务器没回应", "SMTP server stopped responding"))), ms);
        waiters.push({
          resolve: (r) => (clearTimeout(t), resolve(r)),
          reject: (e) => (clearTimeout(t), reject(e)),
        });
      });
    },
  };
}

async function smtpSend(server, user, pass, from, rcpts, msg) {
  let sock = await openSocket(server);
  let rd = smtpReader(sock);
  const expect = async (codes, what) => {
    const r = await rd.read();
    if (!codes.includes(r.code)) throw Object.assign(new Error(`SMTP ${what}: ${r.text}`), { smtpCode: r.code });
    return r;
  };
  const send = (line) => sock.write(line + "\r\n");
  try {
    await expect([220], "greeting");
    const host = "gerdr.local";
    send(`EHLO ${host}`);
    let ehlo = await expect([250], "EHLO");
    if (server.port !== 465) {
      if (!ehlo.lines.some((l) => /^STARTTLS/i.test(l))) throw new Error(T(`${server.host} 不支持加密发信（STARTTLS）`, `${server.host} offers no STARTTLS`));
      send("STARTTLS");
      await expect([220], "STARTTLS");
      sock.removeAllListeners("data");
      sock.removeAllListeners("error");
      sock.removeAllListeners("close");
      sock = await upgradeTLS(sock, server.host);
      rd = smtpReader(sock);
      send(`EHLO ${host}`);
      ehlo = await expect([250], "EHLO");
    }
    const auth = (ehlo.lines.find((l) => /^AUTH[ =]/i.test(l)) || "").toUpperCase();
    if (/\bPLAIN\b/.test(auth) || !/\bLOGIN\b/.test(auth)) {
      send(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`).toString("base64")}`);
      await expect([235], "AUTH");
    } else {
      send("AUTH LOGIN");
      await expect([334], "AUTH");
      send(Buffer.from(user).toString("base64"));
      await expect([334], "AUTH");
      send(Buffer.from(pass).toString("base64"));
      await expect([235], "AUTH");
    }
    send(`MAIL FROM:<${from}>`);
    await expect([250], "MAIL FROM");
    for (const r of rcpts) {
      send(`RCPT TO:<${r}>`);
      await expect([250, 251], `RCPT TO ${r}`);
    }
    send("DATA");
    await expect([354], "DATA");
    const body = msg.toString("latin1").replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
    sock.write(Buffer.from(body + (body.endsWith("\r\n") ? "" : "\r\n") + ".\r\n", "latin1"));
    await expect([250], "DATA");
    send("QUIT");
  } finally {
    setTimeout(() => sock.destroy(), 1000).unref();
  }
}

function encodeWord(s) {
  if (/^[\x20-\x7e]*$/.test(s)) return s;
  // Chunks of whole characters, each ≤ 45 bytes, so no encoded word goes past a line's limit.
  const chunks = [];
  let cur = "";
  for (const ch of s) {
    if (Buffer.byteLength(cur + ch) > 45) {
      chunks.push(cur);
      cur = "";
    }
    cur += ch;
  }
  if (cur) chunks.push(cur);
  return chunks.map((c) => `=?UTF-8?B?${Buffer.from(c).toString("base64")}?=`).join("\r\n ");
}

function fmtAddr(a) {
  if (!a.name) return a.addr;
  const n = /^[\x20-\x7e]*$/.test(a.name) ? `"${a.name.replace(/["\\]/g, "\\$&")}"` : encodeWord(a.name);
  return `${n} <${a.addr}>`;
}

const wrap76 = (b64) => b64.replace(/.{1,76}/g, "$&\r\n");

const MIME_TYPES = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", json: "application/json", zip: "application/zip", mp4: "video/mp4", mov: "video/quicktime", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation" };

async function buildMessage({ from, to, cc, subject, text, html, inReplyTo, references, attachments }) {
  const domain = from.addr.split("@")[1] || "gerdr.local";
  const messageId = `${crypto.randomUUID()}@${domain}`;
  const head = [
    `From: ${fmtAddr(from)}`,
    `To: ${to.map(fmtAddr).join(", ")}`,
    cc.length ? `Cc: ${cc.map(fmtAddr).join(", ")}` : "",
    `Subject: ${encodeWord(subject || "")}`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${messageId}>`,
    inReplyTo ? `In-Reply-To: <${inReplyTo}>` : "",
    references?.length ? `References: ${references.map((r) => `<${r}>`).join(" ")}` : "",
    "MIME-Version: 1.0",
    "X-Mailer: Gerdr",
  ].filter(Boolean);
  const textPart = (type, s) => [`Content-Type: ${type}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", wrap76(Buffer.from(s).toString("base64"))].join("\r\n");
  let body = html
    ? (() => {
        const b = `alt-${crypto.randomUUID()}`;
        return [`Content-Type: multipart/alternative; boundary="${b}"`, "", `--${b}`, textPart("text/plain", text || htmlToText(html)), `--${b}`, textPart("text/html", html), `--${b}--`, ""].join("\r\n");
      })()
    : textPart("text/plain", text || "");
  if (attachments?.length) {
    const b = `mix-${crypto.randomUUID()}`;
    const parts = [`Content-Type: multipart/mixed; boundary="${b}"`, "", `--${b}`, body];
    let total = 0;
    for (const p of attachments) {
      const file = String(p);
      const st = await stat(file).catch(() => null);
      if (!st?.isFile()) throw new Error(T(`找不到文件 ${file}`, `No file ${file}`));
      total += st.size;
      if (total > 25 * MB) throw new Error(T("附件加起来超过 25MB，大多数邮箱收不了", "Attachments exceed 25 MB, which most mail servers refuse"));
      const name = path.basename(file);
      const type = MIME_TYPES[path.extname(name).slice(1).toLowerCase()] || "application/octet-stream";
      const enc = /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, "\\$&")}"` : null;
      const nameParams = enc ? `name=${enc}` : `name="${encodeWord(name).replace(/\r\n /g, "")}"`;
      const dispParams = enc ? `filename=${enc}` : `filename*=UTF-8''${encodeURIComponent(name)}`;
      parts.push(`--${b}`, [`Content-Type: ${type}; ${nameParams}`, "Content-Transfer-Encoding: base64", `Content-Disposition: attachment; ${dispParams}`, "", wrap76((await readFile(file)).toString("base64"))].join("\r\n"));
    }
    parts.push(`--${b}--`, "");
    body = parts.join("\r\n");
  }
  return { messageId, raw: Buffer.from(head.join("\r\n") + "\r\n" + body, "utf8") };
}

// ---------------------------------------------------------------------------------------------------------------
// State: per mailbox the highest UID seen; ids of mail we sent (so a copy coming back isn't an event); a few recent
// messages per thread for events' data.context.

let store = { boxes: {}, sent: [], threads: {} };
let storeLoaded = false;
let saveTimer = null;
const STATE = path.join(DATA, "state.json");

async function loadStore() {
  if (storeLoaded) return;
  storeLoaded = true;
  try {
    store = { boxes: {}, sent: [], threads: {}, ...JSON.parse(await readFile(STATE, "utf8")) };
  } catch {}
}

function saveStore() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await mkdir(DATA, { recursive: true });
      await writeFile(STATE, JSON.stringify(store));
    } catch (e) {
      log("save state failed", e.message);
    }
  }, 500);
}

function remember(key, entry) {
  const t = (store.threads[key] ||= { at: 0, msgs: [] });
  t.at = Date.now();
  t.msgs.push(entry);
  t.msgs = t.msgs.slice(-6);
  const keys = Object.keys(store.threads);
  if (keys.length > 300) {
    keys.sort((a, b) => store.threads[a].at - store.threads[b].at);
    for (const k of keys.slice(0, keys.length - 300)) delete store.threads[k];
  }
  saveStore();
}

// ---------------------------------------------------------------------------------------------------------------
// Accounts: the `accounts` setting is a JSON list, one entry per mailbox, each with its own connection. Every event's
// key starts with the mailbox's address, so a subscriber takes one mailbox with a key pattern (`me@gmail.com/*`): a
// work project's panel takes the work mailbox, a personal one the personal mailbox.

let settings = {};
let stopping = false;
const runners = new Map(); // address → runner

function parseAccounts(v) {
  let list = v;
  if (typeof v === "string") {
    try {
      list = v.trim() ? JSON.parse(v) : [];
    } catch {
      log("accounts setting is not JSON");
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list
    .filter((a) => a && typeof a === "object")
    .map((a) => ({ ...a, email: String(a.email || "").trim() }))
    .filter((a) => {
      const k = a.email.toLowerCase();
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

const credsOK = (a) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a.email) && String(a.password || "").length > 0;

// One status line for all mailboxes in Settings, and each mailbox's own for the add-on's settings layout.
function report() {
  const list = [...runners.values()].map((r) => ({ email: r.acct.email, state: r.state, text: r.text, label: r.server?.label || "" }));
  out({ type: "message", data: { type: "accounts", list } });
  if (!list.length) return status(T("在设置里添加一个邮箱", "Add a mailbox in settings"));
  if (list.length === 1) return status(list[0].text);
  const ok = list.filter((x) => x.state === "ok");
  const bad = list.filter((x) => x.state !== "ok");
  status(
    [ok.length ? T(`${ok.length} 个邮箱已连上（${ok.map((x) => x.email).join("、")}）`, `${ok.length} connected (${ok.map((x) => x.email).join(", ")})`) : "", ...bad.map((x) => `${x.email}：${x.text}`)]
      .filter(Boolean)
      .join(T("；", "; ")),
  );
}

function allowed(acct, addr) {
  const list = String(acct.allow || "")
    .split(/[,\s;，]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  if (!list.length) return true;
  const a = addr.toLowerCase();
  const domain = a.split("@")[1] || "";
  return list.some((x) => (x.startsWith("@") ? domain === x.slice(1) : x.includes("@") ? a === x : domain === x));
}

function isBulk(h) {
  const auto = h1(h, "auto-submitted").toLowerCase();
  if (auto && auto !== "no") return true;
  if (/^(bulk|list|junk|auto_reply)$/i.test(h1(h, "precedence").trim())) return true;
  if (h["list-unsubscribe"] || h["list-id"]) return true;
  if (h["x-autoreply"] || h["x-autorespond"]) return true;
  return false;
}

function safeName(s) {
  return String(s || "file").replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_").slice(0, 120) || "file";
}

async function saveAttachments(me, uid, atts, truncated) {
  const limit = Number(settings.maxFileMB ?? 20) * MB;
  const files = [];
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(DATA, "files", safeName(me), day);
  for (const [i, a] of atts.entries()) {
    // Small inline images are signatures and logos, not what the mail is about.
    if (a.cid && a.disposition !== "attachment" && a.type.startsWith("image/") && (a.content?.length || 0) < 20 * 1024) continue;
    const name = safeName(a.filename || (a.type === "message/rfc822" ? `message-${i + 1}.eml` : `${a.type.replace("/", ".")}-${i + 1}`));
    const size = a.content?.length || 0;
    if (truncated) files.push({ name, type: a.type, error: T("邮件太大，附件没下", "Mail too large, not downloaded") });
    else if (!limit) files.push({ name, type: a.type, size, error: T("设置里关了附件下载", "Downloads are off in settings") });
    else if (size > limit) files.push({ name, type: a.type, size, error: T(`超过 ${settings.maxFileMB}MB`, `Over ${settings.maxFileMB} MB`) });
    else {
      try {
        await mkdir(dir, { recursive: true });
        const p = path.join(dir, `${uid}-${name}`);
        await writeFile(p, a.content);
        files.push({ name, type: a.type, size, path: p });
      } catch (e) {
        files.push({ name, type: a.type, size, error: e.message });
      }
    }
  }
  return files;
}

const CUT = () => T("\n\n…（太长，后面截掉了，全文在 data.text）", "\n\n…(cut, too long; all of it in data.text)");
function cutChars(s, n) {
  return s.length > n ? s.slice(0, n) + CUT() : s;
}
function cutBytes(s, n) {
  if (Buffer.byteLength(s) <= n) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid)) <= n - 200) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo) + CUT();
}

const sentKey = (me, id) => `${me}|${id}`;

async function handleMail(acct, server, uid, raw, truncated) {
  const me = acct.email.toLowerCase();
  const root = parsePart(raw);
  const h = root.h;
  const from = parseAddrs(decodeWords(h1(h, "from")))[0] || { name: "", addr: "" };
  const replyTo = parseAddrs(decodeWords(h1(h, "reply-to")));
  const to = parseAddrs(decodeWords((h.to || []).join(", ")));
  const cc = parseAddrs(decodeWords((h.cc || []).join(", ")));
  const subject = decodeWords(h1(h, "subject")).replace(/\s+/g, " ").trim();
  const messageId = ids(h1(h, "message-id"))[0] || `uid-${uid}@${server.imap.host}`;
  const inReplyTo = ids(h1(h, "in-reply-to"))[0] || "";
  const references = ids((h.references || []).join(" "));
  const thread = references[0] || inReplyTo || messageId;

  // What this mailbox sent itself (a copy back through Cc); mail another of the person's mailboxes sent is news here.
  if (store.sent.includes(sentKey(me, messageId))) return "own";
  if (!from.addr) return "no sender";
  if (!allowed(acct, from.addr)) return "not allowed";
  if (settings.skipBulk !== false && isBulk(h)) return "bulk";

  const { text, atts } = collect(root);
  const { main, quoted } = splitQuoted(text);
  const files = await saveAttachments(me, uid, atts, truncated);
  const who = from.name || from.addr;
  const date = Date.parse(h1(h, "date")) || Date.now();

  // Gerdr keeps an event's text to 20 000 bytes (cut anywhere); data.text holds more, for whoever reads it.
  const body = cutChars(main, 50_000);
  const fileLines = files.map((f) => (f.path ? T(`[附件] ${f.path}`, `[attachment] ${f.path}`) : T(`[附件没下] ${f.name}：${f.error}`, `[attachment not downloaded] ${f.name}: ${f.error}`))).join("\n");
  const subjLine = subject ? `${T("主题", "Subject")}: ${subject}` : "";
  const room = 19_000 - Buffer.byteLength(subjLine + fileLines) - 20;
  const fullText = [subjLine, cutBytes(body, room), fileLines].filter(Boolean).join("\n\n");

  const key = `${me}/${thread}`;
  const context = (store.threads[key]?.msgs || []).slice(-5);
  remember(key, { who, me: from.addr.toLowerCase() === me, text: body.slice(0, 600), at: date });

  // Reply to the sender (or their Reply-To), from the mailbox it came to; the others on the mail aren't copied.
  const replyAddrs = replyTo.length ? replyTo : [from];
  const replySubject = /^(re|回复|答复|回覆)\s*[:：]/i.test(subject) ? subject : `Re: ${subject}`;
  const url =
    server.provider === "gmail"
      ? `https://mail.google.com/mail/u/${encodeURIComponent(me)}/#search/rfc822msgid%3A${encodeURIComponent(messageId)}`
      : undefined;

  out({
    type: "event",
    event: {
      id: `email:${me}:${messageId}`,
      kind: "mail",
      key,
      actor: from.addr.toLowerCase(),
      title: `${who}: ${subject || T("（无主题）", "(no subject)")}`.slice(0, 160),
      text: fullText,
      url,
      at: date,
      data: {
        account: me,
        folder: acct.folder || "INBOX",
        uid,
        messageId,
        threadId: thread,
        inReplyTo: inReplyTo || undefined,
        from: from.addr,
        fromName: from.name || undefined,
        // Name and address, like Slack's "乔巴 (Li Maoqun)": panels show userName as who the mail is from and
        // who a reply goes to, and a name alone doesn't tell the person which address that is.
        userName: from.name ? `${from.name} (${from.addr})` : from.addr,
        to: to.map((a) => a.addr),
        cc: cc.length ? cc.map((a) => a.addr) : undefined,
        subject,
        date: new Date(date).toISOString(),
        place: T(`邮件（${me}）`, `Email (${me})`),
        text: body,
        quoted: quoted ? quoted.slice(0, 4000) : undefined,
        files,
        context,
      },
      reply: {
        kind: "email.send",
        data: {
          from: me,
          to: replyAddrs.map((a) => a.addr),
          subject: replySubject,
          inReplyTo: messageId,
          references: [...references, messageId].slice(-20),
          thread: key,
          takesFiles: true,
        },
      },
    },
  });
  return "event";
}

// What changes a mailbox's connection; its name and allow list are read as mail comes.
const connKey = (a) => JSON.stringify([a.email.toLowerCase(), a.password, a.username || "", a.imapServer || "", a.smtpServer || "", a.folder || "", Boolean(a.off)]);

function startRunner(acct) {
  const r = {
    acct,
    key: connKey(acct),
    state: "connecting",
    text: T("连接中…", "Connecting…"),
    server: null,
    conn: null,
    stopped: false,
    wake: null,
  };
  const set = (state, text) => {
    r.state = state;
    r.text = text;
    if (!r.stopped) report();
  };
  const waitOrWake = (ms) =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      r.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
  r.stop = () => {
    r.stopped = true;
    r.wake?.();
    r.conn?.close();
  };

  const checkNew = async (c, box) => {
    const uids = (await c.searchUids(`UID ${box.last + 1}:*`)).filter((u) => u > box.last);
    if (!uids.length) return;
    // After a long time offline, only the newest mail: a flood of old ones would bury what matters.
    const take = uids.slice(-30);
    if (take.length < uids.length) log(r.acct.email, `skipping ${uids.length - take.length} older new mails`);
    const sizes = new Map((await c.fetch(take.join(","), "UID RFC822.SIZE")).map((x) => [x.uid, x.size]));
    const cap = Math.min(60, Math.max(5, Number(settings.maxFileMB ?? 20) + 5)) * MB;
    for (const uid of take) {
      if (r.stopped) return;
      const truncated = (sizes.get(uid) || 0) > cap;
      const [m] = await c.fetch(String(uid), truncated ? "UID BODY.PEEK[]<0.2097152>" : "UID BODY.PEEK[]");
      if (m?.body) {
        try {
          log(r.acct.email, "mail", uid, await handleMail(r.acct, r.server, uid, m.body, truncated));
        } catch (e) {
          log(r.acct.email, "mail", uid, "failed:", e.stack || e.message);
        }
      }
      box.last = Math.max(box.last, uid);
      saveStore();
    }
  };

  const loop = async () => {
    await loadStore();
    let backoff = 5000;
    const acct = r.acct;
    const me = acct.email.toLowerCase();
    if (acct.off) return set("off", T("已暂停", "Paused"));
    if (!credsOK(acct)) return set("error", T("邮箱地址或密码没填", "Address or password missing"));
    while (!r.stopped && !stopping) {
      let c;
      try {
        r.server = await resolveServers(acct);
        if (r.stopped) return;
        set("connecting", T(`连接 ${r.server.imap.host}…`, `Connecting to ${r.server.imap.host}…`));
        c = r.conn = await Imap.connect(r.server.imap);
        if (r.stopped) return c.close();
        try {
          await c.login(r.server.user, acct.password);
        } catch (e) {
          if (e instanceof ImapError) throw Object.assign(new Error(`${T("登录失败", "Sign-in failed")}（${e.message}）：${r.server.authHint}`), { auth: true });
          throw e;
        }
        const folder = acct.folder?.trim() || "INBOX";
        const sel = await c.select(folder);
        const id = `${me}|${r.server.imap.host}|${folder}`;
        let box = store.boxes[id];
        if (!box || box.uidValidity !== sel.uidValidity) {
          let last = sel.uidNext ? sel.uidNext - 1 : 0;
          if (!sel.uidNext && sel.exists) last = Math.max(0, ...(await c.searchUids("ALL")));
          box = store.boxes[id] = { uidValidity: sel.uidValidity, last };
          saveStore();
          log(acct.email, "starting from uid", last);
        }
        backoff = 5000;
        const canIdle = c.caps.has("IDLE");
        set("ok", T(`已连上 ${acct.email}（${r.server.label}），有新邮件会变成事件`, `Connected to ${acct.email} (${r.server.label}); new mail becomes events`));
        log(acct.email, "connected", r.server.imap.host, r.server.imap.port, "idle:", canIdle);
        while (!r.stopped && !stopping && !c.closed) {
          await checkNew(c, box);
          if (canIdle) await c.idle(9 * 60_000);
          else {
            await waitOrWake(60_000);
            if (r.stopped) break;
            await c.cmd("NOOP");
          }
        }
        c.close();
      } catch (e) {
        c?.close();
        if (stopping || r.stopped) return;
        log(acct.email, "error", e.stack || e.message);
        if (e.permanent) return set("error", e.message);
        if (e.auth) {
          // Retrying a wrong password soon gets accounts locked: wait long, or for the settings to change.
          set("error", e.message);
          await waitOrWake(30 * 60_000);
          continue;
        }
        set("error", T(`${e.message}，${Math.round(backoff / 1000)} 秒后重连…`, `${e.message}; reconnecting in ${Math.round(backoff / 1000)}s…`));
        await waitOrWake(backoff);
        backoff = Math.min(backoff * 2, 5 * 60_000);
      }
    }
  };
  loop().catch((e) => log(acct.email, "loop crashed", e.stack || e.message));
  return r;
}

function applyAccounts() {
  const list = parseAccounts(settings.accounts);
  const want = new Map(list.map((a) => [a.email.toLowerCase(), a]));
  for (const [k, r] of runners) {
    const a = want.get(k);
    if (!a || connKey(a) !== r.key) {
      r.stop();
      runners.delete(k);
    } else r.acct = a; // name / allow changed: no reconnect
  }
  for (const [k, a] of want) if (!runners.has(k)) runners.set(k, startRunner(a));
  // The mailboxes as choices for subscribers (a project's panel takes only the personal one): keys start with them.
  out({ type: "scopes", scopes: list.map((a) => ({ kind: "mail", key: `${a.email.toLowerCase()}/*`, title: a.name ? `${a.email}（${a.name}）` : a.email })) });
  report();
}

// ---------------------------------------------------------------------------------------------------------------
// Sending

const asList = (v) =>
  (Array.isArray(v) ? v : String(v || "").split(/[,;，]/))
    .map((x) => String(x).trim())
    .filter(Boolean)
    .flatMap((x) => parseAddrs(x));

async function saveToSent(server, acct, raw) {
  let c;
  try {
    c = await Imap.connect(server.imap);
    await c.login(server.user, acct.password);
    const boxes = await c.list();
    const sent =
      boxes.find((b) => b.flags.includes("\\sent")) ||
      boxes.find((b) => /^(sent|sent messages|sent items|sent mail|已发送|已發送|已发邮件|&XfJT0ZAB-|&XfJSIJZk-)$/i.test(b.name.split(/[/.]/).pop()));
    if (!sent) return log(acct.email, "no Sent folder found");
    await c.append(sent.name, raw);
  } catch (e) {
    log(acct.email, "save to Sent failed:", e.message);
  } finally {
    c?.close();
  }
}

// The mailbox to send from: `from` (or `account`) when given, else the only one; with several and none named, the
// first, so a reply never silently goes out from the wrong one when the event said which.
function pickAccount(d) {
  const list = parseAccounts(settings.accounts).filter((a) => !a.off);
  if (!list.length) throw new Error(T("还没在设置里添加邮箱", "No mailbox in settings yet"));
  const want = String(d.from || d.account || "").trim();
  if (want) {
    const addr = (parseAddrs(want)[0]?.addr || want).toLowerCase();
    const a = list.find((x) => x.email.toLowerCase() === addr);
    if (!a) throw new Error(T(`没有 ${addr} 这个邮箱（设置里有：${list.map((x) => x.email).join("、")}）`, `No mailbox ${addr} (set up: ${list.map((x) => x.email).join(", ")})`));
    return a;
  }
  return list[0];
}

async function sendMail(d) {
  if (d.text == null && !d.html) throw new Error(T("没有正文", "No text"));
  const acct = pickAccount(d);
  if (!credsOK(acct)) throw new Error(T(`${acct.email} 的密码没填`, `No password for ${acct.email}`));
  const server = runners.get(acct.email.toLowerCase())?.server || (await resolveServers(acct));
  const to = asList(d.to);
  const cc = asList(d.cc);
  const bcc = asList(d.bcc);
  if (!to.length) throw new Error(T("没有收件人（to）", "No recipient (to)"));
  const from = { name: String(acct.name || "").trim(), addr: acct.email };
  const { messageId, raw } = await buildMessage({
    from,
    to,
    cc,
    subject: String(d.subject || ""),
    text: d.text == null ? "" : String(d.text),
    html: d.html ? String(d.html) : "",
    inReplyTo: d.inReplyTo ? String(d.inReplyTo).replace(/[<>]/g, "") : "",
    references: (Array.isArray(d.references) ? d.references : ids(d.references)).map((x) => String(x).replace(/[<>]/g, "")),
    // files: what chat sources take them as too, so whoever answers any source (takesFiles) says it one way
    attachments: [d.attachments, d.files].flat().filter(Boolean),
  });
  const rcpts = [...new Set([...to, ...cc, ...bcc].map((a) => a.addr))];
  await smtpSend(server.smtp, server.user, acct.password, from.addr, rcpts, raw);
  store.sent.push(sentKey(acct.email.toLowerCase(), messageId));
  store.sent = store.sent.slice(-300);
  if (d.thread) remember(String(d.thread), { who: from.name || from.addr, me: true, text: String(d.text || "").slice(0, 600), at: Date.now() });
  saveStore();
  log(acct.email, "sent", messageId, "to", rcpts.join(","));
  if (settings.saveSent !== false && !server.keepsSent) await saveToSent(server, acct, raw);
}

// Every event gets its receipt ("receipts": true in addon.json): whoever sent it waits for it, and learns why when it
// didn't go out, instead of taking it as sent the moment it was emitted.
async function onGerdrEvent(e) {
  if (e.kind !== "email.send") return;
  let error;
  try {
    await sendMail(e.data ?? {});
  } catch (err) {
    error = err.message;
    log("send failed:", error);
    status(T(`发信失败：${error}`, `Couldn't send: ${error}`));
    setTimeout(() => report(), 5 * 60_000).unref();
  }
  if (e.id) out({ type: "handled", event: e.id, ...(error ? { error } : {}) });
}

// ---------------------------------------------------------------------------------------------------------------
// Gerdr IPC

export { Imap, smtpSend, parsePart, collect, splitQuoted, parseAddrs, decodeWords, htmlToText, buildMessage, resolveServers, parseParams };

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  let gotSettings = false;
  setTimeout(() => {
    if (!gotSettings && !stopping) status(T("Gerdr 没把设置发过来：升级 Gerdr 后再开这个插件", "Gerdr did not send settings: upgrade Gerdr and re-enable this add-on"));
  }, 5000).unref();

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
      gotSettings = true;
      settings = { maxFileMB: 20, skipBulk: true, saveSent: true, ...(m.settings ?? {}) };
      applyAccounts();
    } else if (m.type === "message" && m.data?.type === "accounts?") {
      report();
    } else if (m.type === "event" && m.event) {
      onGerdrEvent(m.event).catch((e) => log("send failed", e.message));
    }
  });

  rl.on("close", () => {
    stopping = true;
    for (const r of runners.values()) r.stop();
    setTimeout(() => process.exit(0), 300);
  });
}

// Recognition on this computer ("Recognize with" → This computer): TinyASR (github.com/dkaraush/tinyasr, Apache-2.0),
// a ~37 MB model per language, run as WebAssembly — one file for every platform, nothing to compile or install.
//
// Why a service and not the page: the model is loaded once for every window, and a phone uses the computer's. It is
// "onDemand" (addon.json): the page's first message starts it, and it leaves when this recognizer is no longer picked,
// so nobody else has the process.
//
// The UI half sends {id, op: "check"} and gets {id} or {id, error}. A recording is a run of {id, op: "audio", pcm: base64
// of 16 kHz mono 16-bit PCM}, the first with first: true and words: […] (hints), the last with end: true (or
// {id, op: "close"} to drop it); {id, done, hyp} come back as it's recognized (hyp may still change), the last with
// end: true. The model runs in a worker thread (this same file), so it doesn't hold up Gerdr's lines on stdin.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { gunzipSync } from "node:zlib";

if (isMainThread) serve();
else recognizer(workerData);

// ---------- the service ----------

function serve() {
  const DATA = process.env.GERDR_ADDON_DATA || process.cwd();
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const status = (text) => out({ type: "status", text });
  let zh = true;
  const T = (z, e) => (zh ? z : e);

  // Pinned to a commit and checked by hash (of the unpacked file), so any mirror will do: Hugging Face and GitHub are
  // slow or blocked on some networks
  const GIT = "dkaraush/tinyasr@c2e03f26442ab2e4b9e14c3919a85eede2f86d84";
  const HF = "TelegramMessenger/TinyASR/resolve/0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";
  const model = (name, sha256) => ({
    name,
    sha256,
    urls: ["https://huggingface.co", "https://hf-mirror.com"].map((h) => `${h}/${HF}/models/${name}.gz`),
  });
  const ENGINE = {
    name: "tinyasr.wasm",
    sha256: "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7",
    urls: [`https://cdn.jsdelivr.net/gh/${GIT}/web/tinyasr.wasm`, `https://raw.githubusercontent.com/${GIT.replace("@", "/")}/web/tinyasr.wasm`],
  };
  const VAD = model("silero_vad.onnx", "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31");
  const ZH = model("zh.tzf", "77e634e6b16298862169df056b9f279dc9d4fd13f982eccc4f690c86a35e1bdd");
  const PACKS = {
    "zh-Hans": ZH,
    "zh-Hant": ZH,
    yue: model("yue.tzf", "a1976fee77ded43003a17bfd6c77645b264c79b3d09543e2bb07d26fa648132c"),
    en: model("en-ru-uk.tzf", "78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69"),
    ja: model("ja.tzf", "a26b9d0a81371d26fd8bb53feff6488051496d9843da86a74f5838dc560b6da8"),
    ko: model("ko.tzf", "e35c44fd5da9f41daed7a7a2f18ef5cf3c00946a828de698258a28dce367dc4b"),
  };

  /** Where a file is: the copy on disk when it's whole, else downloaded from the first source that gives the right bytes. */
  async function fetched({ name, sha256, urls }, onDownload) {
    const right = (b) => createHash("sha256").update(b).digest("hex") === sha256;
    const at = path.join(DATA, name);
    const kept = await readFile(at).catch(() => null);
    if (kept && right(kept)) return at;
    const failed = [];
    for (const url of urls) {
      try {
        onDownload();
        const body = await download(url, name);
        const bytes = url.endsWith(".gz") ? gunzipSync(body) : body;
        if (!right(bytes)) throw new Error("checksum mismatch");
        await mkdir(DATA, { recursive: true });
        const part = `${at}.${Date.now()}.part`; // its own: a language switched back and forth downloads twice
        await writeFile(part, bytes);
        await rename(part, at);
        return at;
      } catch (e) {
        failed.push(`${new URL(url).host}: ${e.cause?.message ?? e.message}`);
      }
    }
    throw new Error(T(`${name} 下载失败（${failed.join("；")}）`, `Couldn't download ${name} (${failed.join("; ")})`));
  }

  async function download(url, name) {
    const quiet = new AbortController();
    const wait = () => setTimeout(() => quiet.abort(new Error("no data for 20s")), 20_000);
    let timer = wait();
    try {
      const r = await fetch(url, { signal: quiet.signal });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const total = Number(r.headers.get("content-length"));
      const chunks = [];
      let got = 0;
      let told = 0;
      for await (const c of r.body) {
        clearTimeout(timer);
        timer = wait();
        chunks.push(c);
        got += c.length;
        if (!name.endsWith(".tzf") || Date.now() - told < 1000) continue; // the others are over in a moment
        told = Date.now();
        progress = `${(got / 1e6).toFixed(0)}${total ? ` / ${(total / 1e6).toFixed(0)}` : ""} MB`;
        status(T(`正在下载本机识别模型：${progress}`, `Downloading the recognition model: ${progress}`));
      }
      return Buffer.concat(chunks);
    } finally {
      clearTimeout(timer);
    }
  }

  let lang = ""; // the language to recognize; "" while another recognizer is picked
  let engine = null; // {lang, ready: Promise<Worker>, known: Promise, up, error}: the model of `lang`, being fetched or loaded
  let progress = "";
  let leaving; // the timer that ends the process
  const live = new Set(); // ids of the recordings the worker has

  /** The recognizer for the language picked now, started when there is none (or the last try failed). */
  function start() {
    if (engine?.lang === lang && !engine.error) return engine;
    stop();
    progress = "";
    const mine = { lang, up: false, error: "", worker: null };
    // known: it's up, failed, or has to be downloaded first. Loading files already here is quick, worth waiting for
    mine.known = new Promise((ok) => (mine.tell = ok));
    engine = mine;
    mine.ready = open(mine);
    mine.ready.then(
      () => {
        mine.up = true;
        mine.tell();
        if (engine === mine) status(T("本机识别已就绪", "Recognition on this computer is ready"));
      },
      (e) => {
        mine.error = e.message;
        mine.tell();
        console.error(e);
        if (engine === mine) status(e.message);
      },
    );
    return mine;
  }

  async function open(mine) {
    status(T("正在准备本机识别…", "Getting recognition on this computer ready…"));
    const get = (f) => fetched(f, mine.tell);
    const files = { wasm: await get(ENGINE), vad: await get(VAD), asr: await get(PACKS[mine.lang]) };
    if (engine !== mine) throw new Error("superseded"); // another language or recognizer was picked meanwhile
    const worker = new Worker(new URL(import.meta.url), { workerData: { ...files, lang: mine.lang } });
    mine.worker = worker;
    await new Promise((ok, no) => {
      const lost = (e) => {
        no(e);
        mine.error = e.message; // the next request starts another
        if (engine === mine) dropAll(e);
      };
      worker.on("error", lost);
      worker.on("exit", () => lost(new Error("recognizer stopped")));
      worker.on("message", (m) => {
        if (m.ready) return ok();
        if (!live.has(m.id)) return; // closed meanwhile
        if (m.error || m.end) live.delete(m.id);
        out({ type: "message", data: m });
      });
    });
    return worker;
  }

  function stop() {
    engine?.worker?.terminate();
    engine = null;
    dropAll(new Error("recognizer stopped"));
  }

  function dropAll(e) {
    for (const id of live) out({ type: "message", data: { id, error: e.message } });
    live.clear();
  }

  async function answer({ id, op, pcm, words, first, end }) {
    if (op === "close") {
      if (live.delete(id)) engine?.worker?.postMessage({ id, close: true });
      return;
    }
    if (!lang) throw new Error(T("设置里没有选本机识别", "Recognition on this computer isn't picked in the settings"));
    const failed = engine?.error; // say why the last try failed; this request starts the next
    const mine = start();
    await mine.known;
    if (!mine.up) {
      // Don't hold a recording for a download: say how far it is
      if (failed || mine.error) throw new Error(failed || mine.error);
      throw new Error(T(`本机识别模型还没准备好${progress && `（${progress}）`}，稍后再试`, `The recognition model isn't ready yet${progress && ` (${progress})`}: try again shortly`));
    }
    if (op === "check") return out({ type: "message", data: { id } });
    if (first) live.add(id);
    else if (!live.has(id)) throw new Error(T("本机识别中途重启了", "Recognition on this computer restarted")); // or closed: nobody listens
    mine.worker.postMessage({ id, pcm: Buffer.from(pcm, "base64"), words, end });
  }

  createInterface({ input: process.stdin })
    .on("line", (line) => {
      const m = JSON.parse(line);
      if (m.type === "hello") zh = m.lang !== "en";
      else if (m.type === "settings") {
        const s = m.settings ?? {};
        const picked = s.enableInput !== false && s.asrProvider === "local";
        const next = picked ? (PACKS[s.localLang] ? s.localLang : "zh-Hans") : "";
        if (next === lang && (lang || engine)) return;
        lang = next;
        clearTimeout(leaving);
        if (lang) return void start();
        stop();
        // Not at once: a message right behind this line still gets its answer
        leaving = setTimeout(() => process.exit(0), 1000);
      } else if (m.type === "message" && m.data?.id) {
        const { id } = m.data;
        answer(m.data).catch((e) => out({ type: "message", data: { id, error: e.message } }));
      }
    })
    .on("close", () => process.exit(0)); // Gerdr closes stdin to stop us
}

// ---------- the worker thread: TinyASR's C API (include/tinyasr.h) over WebAssembly ----------

async function recognizer(files) {
  const { lang } = files;
  const [wasm, vad, asr] = await Promise.all([files.wasm, files.vad, files.asr].map((f) => readFile(f)));
  const { instance } = await WebAssembly.instantiate(wasm, { env: { now: () => performance.now() / 1000 } });
  const x = instance.exports;
  const heap = () => new Uint8Array(x.memory.buffer); // a new view each time: the buffer changes when memory grows
  /** Runs fn with the bytes copied into the module's memory. */
  const lent = (bytes, fn) => {
    const p = x.tinyasr_alloc(bytes.length);
    heap().set(bytes, p);
    try {
      return fn(p, bytes.length);
    } finally {
      x.tinyasr_dealloc(p, bytes.length);
    }
  };
  const cstr = (s) => Buffer.from(`${s}\0`);
  const read = (p) => {
    const m = heap();
    return Buffer.from(m.subarray(p, m.indexOf(0, p))).toString();
  };
  const ERR = 512;
  const err = x.tinyasr_alloc(ERR);
  const models = lent(asr, (a, an) => lent(vad, (v, vn) => x.tinyasr_load(a, an, v, vn, err, ERR)));
  if (!models) throw new Error(read(err));

  // Beam search is what uses the hints, but it can lose whole stretches of fast speech (tinyasr issue #91). Measured:
  // Chinese gets names right only with it and lost nothing; English lost sentences, and is as good without
  const BEAM = lang === "en" ? 1 : 4;
  const sessions = new Map(); // id → {s, done, hyp, pcm: […], at}

  const wordsOf = (ws) => (ws ?? []).map((w) => (w.join ? "" : " ") + w.text).join("");
  /** No space at the start, nor between Chinese sentences (Korean has its own). */
  const tidy = (t) => t.trimStart().replace(/(?<=[\u3000-\u9fff\uff00-\uffef]) +(?=[\u3000-\u9fff])/g, "");

  /** Takes the session's events; whether the text changed. */
  function hear(o, events) {
    if (!events) return false;
    const was = o.done + o.hyp;
    let { done, hyp } = o;
    let settled = false;
    for (const e of JSON.parse(events)) {
      if (e.type === "partial") hyp = wordsOf(e.open) + wordsOf(e.tail);
      else if (e.type === "commit") [done, hyp, settled] = [done + wordsOf(e.words), "", true];
    }
    // Settling can lose most of what was on screen (the same issue): then what was there stands
    if (settled && was.length - o.done.length > 20 && (done + hyp).length - o.done.length < (was.length - o.done.length) * 0.6) [done, hyp] = [was, ""];
    [o.done, o.hyp] = [done, hyp];
    return done + hyp !== was || settled;
  }

  function open(id, words) {
    for (const [k, o] of sessions) if (Date.now() - o.at > 60_000) close(k); // its window went away
    const s = lent(cstr(lang), (l) => x.tinyasr_session_new(models, l, 0, BEAM, 0, err, ERR));
    if (!s) throw new Error(read(err));
    if (words?.length) lent(cstr(words.join(", ")), (w) => x.tinyasr_session_set_context(s, w, 0, 0, 0));
    sessions.set(id, { s, done: "", hyp: "", pcm: [], at: Date.now() });
  }
  function close(id) {
    const o = sessions.get(id);
    if (o) x.tinyasr_session_free(o.s);
    sessions.delete(id);
  }

  /** What has come in since the last time, at once: a slow computer catches up instead of falling behind. */
  function work(id) {
    const o = sessions.get(id);
    if (!o) return;
    try {
      const pcm = Buffer.concat(o.pcm);
      o.pcm = [];
      o.queued = false;
      const n = pcm.length >> 1;
      let changed = false;
      if (n) {
        const floats = new Float32Array(n);
        for (let i = 0; i < n; i++) floats[i] = pcm.readInt16LE(i * 2) / 0x8000;
        changed = lent(new Uint8Array(floats.buffer), (p) => hear(o, str(x.tinyasr_session_push(o.s, p, n))));
      }
      if (o.end) {
        hear(o, str(x.tinyasr_session_finish(o.s)));
        // "..." is its mark for a sentence cut off, not something said
        parentPort.postMessage({ id, done: tidy(o.done + o.hyp).replace(/(\.{3}|…)\s*$/, ""), hyp: "", end: true });
        close(id);
      } else if (changed) {
        const done = tidy(o.done);
        parentPort.postMessage({ id, done, hyp: tidy(o.done + o.hyp).slice(done.length) });
      }
    } catch (e) {
      close(id);
      parentPort.postMessage({ id, error: e.message });
    }
  }
  const str = (p) => (p ? read(p) : "");

  parentPort.on("message", ({ id, pcm, words, end, close: drop }) => {
    if (drop) return close(id);
    try {
      if (!sessions.has(id)) open(id, words);
    } catch (e) {
      return parentPort.postMessage({ id, error: e.message });
    }
    const o = sessions.get(id);
    o.at = Date.now();
    if (pcm.length) o.pcm.push(pcm);
    o.end ||= end;
    if (!o.queued) setImmediate(work, id); // after the messages already here
    o.queued = true;
  });
  parentPort.postMessage({ ready: true });
}

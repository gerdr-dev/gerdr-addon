// Recognition on this computer ("Recognize with" → This computer): TinyASR (github.com/dkaraush/tinyasr, Apache-2.0),
// a ~37 MB model per language, run as WebAssembly — one file for every platform, nothing to compile or install.
//
// Why a service and not the page: the model is loaded once for every window, and a phone uses the computer's. It is
// "onDemand" (addon.json): the page's first message starts it, and it leaves when this recognizer is no longer picked,
// so nobody else has the process.
//
// The UI half sends {id, op: "check"} or {id, op: "recognize", pcm: base64 of 16 kHz mono 16-bit PCM, words: […]} and
// gets {id, text} or {id, error}. The model runs in a worker thread (this same file), so a long clip doesn't hold up
// Gerdr's lines on stdin.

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
  const waiting = new Map(); // id → {done, fail} of what the worker was given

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
        if (engine === mine) for (const [id, w] of waiting) waiting.delete(id), w.fail(e);
      };
      worker.on("error", lost);
      worker.on("exit", () => lost(new Error("recognizer stopped")));
      worker.on("message", (m) => {
        if (m.ready) return ok();
        const w = waiting.get(m.id);
        waiting.delete(m.id);
        if (m.error) w?.fail(new Error(m.error));
        else w?.done(m.text);
      });
    });
    return worker;
  }

  function stop() {
    engine?.worker?.terminate();
    engine = null;
    for (const [id, w] of waiting) waiting.delete(id), w.fail(new Error("recognizer stopped"));
  }

  async function answer({ id, op, pcm, words }) {
    if (!lang) throw new Error(T("设置里没有选本机识别", "Recognition on this computer isn't picked in the settings"));
    const failed = engine?.error; // say why the last try failed; this request starts the next
    const mine = start();
    await mine.known;
    if (!mine.up) {
      // Don't hold a recording for a download: say how far it is
      if (failed || mine.error) throw new Error(failed || mine.error);
      throw new Error(T(`本机识别模型还没准备好${progress && `（${progress}）`}，稍后再试`, `The recognition model isn't ready yet${progress && ` (${progress})`}: try again shortly`));
    }
    if (op === "check") return "";
    const worker = await mine.ready;
    return new Promise((done, fail) => {
      waiting.set(id, { done, fail });
      worker.postMessage({ id, pcm: Buffer.from(pcm, "base64"), words });
    });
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
        answer(m.data).then(
          (text) => out({ type: "message", data: { id, text } }),
          (e) => out({ type: "message", data: { id, error: e.message } }),
        );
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

  const run = (samples, words, beam) => {
    const f = lent(cstr(lang), (l) => x.tinyasr_file_new(models, l, beam, err, ERR));
    if (!f) throw new Error(read(err));
    try {
      if (words) lent(cstr(words), (w) => x.tinyasr_file_set_context(f, w, 0, 0, 0));
      lent(samples, (p, n) => x.tinyasr_file_push(f, p, n / 4));
      x.tinyasr_file_finish(f);
      let text = "";
      for (let p; (p = x.tinyasr_file_next(f)); ) {
        for (const w of JSON.parse(read(p))) text += (w.join ? "" : " ") + w.text;
      }
      return text.trim();
    } finally {
      x.tinyasr_file_free(f);
    }
  };

  parentPort.on("message", ({ id, pcm, words = [] }) => {
    try {
      const n = pcm.length >> 1;
      const ints = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
      const floats = new Float32Array(n);
      for (let i = 0; i < n; i++) floats[i] = ints.getInt16(i * 2, true) / 0x8000;
      const samples = new Uint8Array(floats.buffer);
      let text = run(samples, words.join(", "), 4);
      // The beam search can lose whole stretches of fast speech that the greedy one gets (tinyasr issue #91): when
      // there's little text for the length, see what greedy gives, and take it when that is clearly more (it knows no
      // hints). English takes some 12-15 letters a second, the others 4-5 characters: half of that is little
      if (text.length < (n / 16000) * (lang === "en" ? 7 : 2)) {
        const greedy = run(samples, "", 1);
        if (greedy.length > text.length * 1.2) text = greedy;
      }
      parentPort.postMessage({ id, text });
    } catch (e) {
      parentPort.postMessage({ id, error: e.message });
    }
  });
  parentPort.postMessage({ ready: true });
}

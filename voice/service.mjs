// Recognition on this computer ("Recognize with" → This computer), by one of two models:
// - TinyASR (github.com/dkaraush/tinyasr, Apache-2.0), ~37 MB per language, run as WebAssembly: one file for every
//   platform, nothing to compile or install.
// - X-ASR (github.com/Gilgamesh-J/X-ASR, Apache-2.0), ~170 MB, Chinese and English mixed, run by sherpa-onnx's prebuilt
//   Node module (one per platform, from npm). Measured on 90 real mixed utterances: 11.7% errors against TinyASR's
//   16.5%, at an eighth of the time; it takes 550–800 MB of memory.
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
import { createReadStream, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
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

  // X-ASR, the 960 ms streaming one with punctuation, int8. sherpa-onnx publishes it as one .tar.bz2, which Node can't
  // unpack; this repository has the same files one by one (the hashes are of sherpa-onnx's)
  const XHF = "FreedomX77/X-ASR-960ms-INT8/resolve/2d28766fcedbb5ac4546e1c37564ee30b148ffe5";
  const xfile = (name, sha256) => ({
    name: `x-asr-960/${name}`,
    sha256,
    urls: ["https://huggingface.co", "https://hf-mirror.com"].map((h) => `${h}/${XHF}/${name}`),
  });
  const XASR = {
    encoder: xfile("encoder.onnx", "017e3cf23097302dbc57ebd72cf4a209cf55c367920669e2d9ce9c0381a96ddd"),
    decoder: xfile("decoder.onnx", "a1cbc9eac2d5e3fb6617a218c67ad6daaa7f4e0fd225f08b2c22ab0413c8c257"),
    joiner: xfile("joiner.onnx", "aedb7fa697b2ab43f20499826fff7c997eea7d67db77be97769aeeeb726e63b3"),
    tokens: xfile("tokens.txt", "b818a60878b9aae978cbb8ad594acbd403d76d1af2e31ef4197c84e2dbdba27c"),
    bpe: xfile("bpe.model", "f87a38025a5fdd1e4e9591f6a44bb81295097ce0b80df6f4ab9f44e52c64ca5f"),
  };
  const SHERPA = "2.0.4";
  const SHERPA_SHA512 = {
    "darwin-arm64": "s4NckU2HXB+cdWVELMnSGcTEzPUXB4lHGipESIuCWnUdsLWE68YmGuxczykgaWqci5uHFp2Szd19YRcjsSAv4Q==",
    "darwin-x64": "5xy7EAeHETMxumpvH9XVNCu6ObK9SuSdqgYUoU73Ov3POAh7VM0axUGjPrfenRrdfkoomcs2jaTg48NvHama1Q==",
    "win-x64": "Lf1A2KpglbuiGpGDZYmZmsCmo52VzpKJD/3UU2ZGbva1vx2SdrOy6regSTJEJ5+qLS+eyJTYZ6O78gwWNFPR3g==",
    "win-arm64": "kYLuNMj2Gl+smZhqwrxeVa1t+TyM4Q/flcQ05aAWgt9xZp82augzRZCOozrROZ+Ez/z4teI1d92KmNp5tB/lww==",
    "linux-x64": "jN2ZD8zg7WNLJtE9+qBytyQ6okyppEEfnjOZYE2dRQL1fLlfCwpA94y2W1RoF99dI6KxYHanvWILIqs0jsRSBQ==",
    "linux-arm64": "iou2bxfwlEhQ+mx5D44dBL3RtpkZGdPmpFUrNEy2wORZRVJHZKSI4o+GyafWw/IkCpRF9eCGGZtFM0K1Nx6eMA==",
  };

  /** sherpa-onnx's Node module for this computer: a folder with sherpa-onnx.node and the libraries it loads. */
  async function sherpa(onDownload) {
    const plat = `${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
    const sha512 = SHERPA_SHA512[plat];
    if (!sha512) throw new Error(T(`X-ASR 不支持这台电脑（${plat}），换成 TinyASR 吧`, `X-ASR doesn't run on this computer (${plat}): pick TinyASR`));
    const dir = path.join(DATA, `sherpa-onnx-${SHERPA}-${plat}`);
    if (await stat(dir).catch(() => null)) return dir; // only ever put there whole (the rename below)
    const pkg = `sherpa-onnx-${plat}`;
    const tar = await firstGood(pkg, ["https://registry.npmjs.org", "https://registry.npmmirror.com"].map((h) => `${h}/${pkg}/-/${pkg}-${SHERPA}.tgz`), onDownload, (body) => {
      if (createHash("sha512").update(body).digest("base64") !== sha512) throw new Error("checksum mismatch");
      return gunzipSync(body);
    });
    const part = `${dir}.${Date.now()}.part`;
    await mkdir(part, { recursive: true });
    // A tar is 512-byte headers (the name at 0, the size in octal at 124), each followed by its file, padded
    for (let at = 0; at + 512 <= tar.length && tar[at]; ) {
      const text = (from, n) => tar.toString("utf8", at + from, at + from + n).split("\0")[0];
      const size = parseInt(text(124, 12), 8) || 0;
      const name = path.basename(text(0, 100)); // the package is flat: nothing lands outside the folder
      if (/\.(node|dylib|dll|so)(\.|$)/.test(name)) await writeFile(path.join(part, name), tar.subarray(at + 512, at + 512 + size));
      at += 512 + Math.ceil(size / 512) * 512;
    }
    await rename(part, dir).catch(async (e) => {
      await rm(part, { recursive: true, force: true });
      if (!(await stat(dir).catch(() => null))) throw e; // else another try got there first
    });
    return dir;
  }

  /** Where a file is: the copy on disk when it's whole, else downloaded from the first source that gives the right bytes. */
  async function fetched({ name, sha256, urls }, onDownload) {
    const right = (b) => createHash("sha256").update(b).digest("hex") === sha256;
    const at = path.join(DATA, name);
    if ((await sha256Of(at).catch(() => "")) === sha256) return at;
    const bytes = await firstGood(name, urls, onDownload, (body, url) => {
      const b = url.endsWith(".gz") ? gunzipSync(body) : body;
      if (!right(b)) throw new Error("checksum mismatch");
      return b;
    });
    await mkdir(path.dirname(at), { recursive: true });
    const part = `${at}.${Date.now()}.part`; // its own: a language switched back and forth downloads twice
    await writeFile(part, bytes);
    await rename(part, at);
    return at;
  }

  /** Read in pieces: the biggest is 155 MB, which the process would keep. */
  async function sha256Of(file) {
    const h = createHash("sha256");
    for await (const c of createReadStream(file)) h.update(c);
    return h.digest("hex");
  }

  /** What `check` makes of the first source whose bytes it takes (it throws on wrong ones). */
  async function firstGood(name, urls, onDownload, check) {
    const failed = [];
    for (const url of urls) {
      try {
        onDownload();
        return check(await download(url, name), url);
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
        if (!(name.endsWith(".tzf") || total > 5e6) || Date.now() - told < 1000) continue; // the others are over in a moment
        told = Date.now();
        progress = `${(got / 1e6).toFixed(0)}${total ? ` / ${(total / 1e6).toFixed(0)}` : ""} MB`;
        status(T(`正在下载本机识别模型：${progress}`, `Downloading the recognition model: ${progress}`));
      }
      return Buffer.concat(chunks);
    } finally {
      clearTimeout(timer);
    }
  }

  let lang = ""; // the language to recognize, or "x-asr"; "" while another recognizer is picked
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
    const files = {};
    if (mine.lang === "x-asr") {
      files.sherpa = await sherpa(mine.tell);
      for (const k in XASR) files[k] = await get(XASR[k]);
      files.words = path.join(DATA, "x-asr-960", "words.txt");
    } else Object.assign(files, { wasm: await get(ENGINE), vad: await get(VAD), asr: await get(PACKS[mine.lang]) });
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
        const pick = s.enableInput !== false ? s.asrProvider : "";
        const next = pick === "xasr" ? "x-asr" : pick === "local" ? (PACKS[s.localLang] ? s.localLang : "zh-Hans") : "";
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

// ---------- the worker thread: the recordings, each a session of the model picked ----------

// A model gives open(words) → a session with {done, hyp}; hear(session, floats) and finish(session) put what was said
// there, hear telling whether it changed; free(session)
async function recognizer(files) {
  const model = files.lang === "x-asr" ? xasr(files) : await tinyasr(files);
  const sessions = new Map(); // id → {s, pcm: […], at}

  /** No space at the start, nor between Chinese sentences (Korean has its own). */
  const tidy = (t) => t.trimStart().replace(/(?<=[\u3000-\u9fff\uff00-\uffef]) +(?=[\u3000-\u9fff])/g, "");

  function open(id, words) {
    for (const [k, o] of sessions) if (Date.now() - o.at > 60_000) close(k); // its window went away
    sessions.set(id, { s: model.open(words ?? []), pcm: [], at: Date.now() });
  }
  function close(id) {
    const o = sessions.get(id);
    if (o) model.free(o.s);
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
        changed = model.hear(o.s, floats);
      }
      if (o.end) {
        model.finish(o.s);
        // "..." is TinyASR's mark for a sentence cut off, not something said
        parentPort.postMessage({ id, done: tidy(o.s.done + o.s.hyp).replace(/(\.{3}|…)\s*$/, ""), hyp: "", end: true });
        close(id);
      } else if (changed) {
        const done = tidy(o.s.done);
        parentPort.postMessage({ id, done, hyp: tidy(o.s.done + o.s.hyp).slice(done.length) });
      }
    } catch (e) {
      close(id);
      parentPort.postMessage({ id, error: e.message });
    }
  }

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

// ---------- TinyASR: its C API (include/tinyasr.h) over WebAssembly ----------

async function tinyasr({ lang, ...files }) {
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
  const str = (p) => (p ? read(p) : "");
  const ERR = 512;
  const err = x.tinyasr_alloc(ERR);
  const models = lent(asr, (a, an) => lent(vad, (v, vn) => x.tinyasr_load(a, an, v, vn, err, ERR)));
  if (!models) throw new Error(read(err));

  // Beam search is what uses the hints, but it can lose whole stretches of fast speech (tinyasr issue #91). Measured:
  // Chinese gets names right only with it and lost nothing; English lost sentences, and is as good without
  const BEAM = lang === "en" ? 1 : 4;
  const wordsOf = (ws) => (ws ?? []).map((w) => (w.join ? "" : " ") + w.text).join("");

  /** Takes the session's events; whether the text changed. */
  function take(o, events) {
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

  return {
    open(words) {
      const s = lent(cstr(lang), (l) => x.tinyasr_session_new(models, l, 0, BEAM, 0, err, ERR));
      if (!s) throw new Error(read(err));
      if (words.length) lent(cstr(words.join(", ")), (w) => x.tinyasr_session_set_context(s, w, 0, 0, 0));
      return { s, done: "", hyp: "" };
    },
    hear: (o, floats) => lent(new Uint8Array(floats.buffer), (p) => take(o, str(x.tinyasr_session_push(o.s, p, floats.length)))),
    finish: (o) => void take(o, str(x.tinyasr_session_finish(o.s))),
    free: (o) => x.tinyasr_session_free(o.s),
  };
}

// ---------- X-ASR: sherpa-onnx's Node module, called as its own sherpa-onnx-node package does ----------

function xasr(files) {
  const so = createRequire(import.meta.url)(path.join(files.sherpa, "sherpa-onnx.node"));
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  const vocab = `${files.bpe}.vocab`;
  writeFileSync(vocab, bpeVocab(readFileSync(files.bpe)));

  // This module takes hint words only when the model is loaded (sherpa-onnx has them per stream; the Node module
  // doesn't pass them on), and loading takes over a second. So the words add up, the newest first, and it loads
  // again only for one it hasn't had; the sound waits meanwhile and is caught up with, nothing of it is lost.
  const KEEP = 100;
  let words = [];
  try {
    words = readFileSync(files.words, "utf8").split("\n").filter(Boolean); // last time's, so the first recording seldom waits
  } catch {
    // the first time
  }
  // One word it can't spell (it has no digits, for one) and it takes none of them: only the characters it knows
  const known = new Set(readFileSync(files.tokens, "utf8").split("\n").map((l) => l.slice(0, l.lastIndexOf(" "))).filter((t) => /^[A-Za-z\u4e00-\u9fff]$/.test(t)));
  const clean = (w) => [...w].map((c) => (known.has(c) ? c : " ")).join("").replace(/ +/g, " ").trim();
  const load = () => {
    writeFileSync(files.words, words.map((w) => `${w}\n`).join(""));
    const r = so.createOnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
        tokens: files.tokens,
        numThreads: 2,
        modelingUnit: "cjkchar+bpe",
        bpeVocab: vocab,
      },
      decodingMethod: "modified_beam_search",
      maxActivePaths: 4,
      ...(words.length ? { hotwordsFile: files.words, hotwordsScore: 1.5 } : {}),
      // A pause settles what was said before it
      enableEndpoint: true,
      rule1MinTrailingSilence: 2.4,
      rule2MinTrailingSilence: 1.2,
      rule3MinUtteranceLength: 1e6,
    });
    if (!r) throw new Error("sherpa-onnx couldn't load the model");
    return r;
  };
  let model = load();

  // It spells abbreviations out: "C S V"
  const text = (o) => JSON.parse(so.getOnlineStreamResultAsJson(o.r, o.s)).text.replace(/\b[A-Z](?: [A-Z])+\b/g, (m) => m.replaceAll(" ", ""));
  /** What follows a pause. It often leaves out the mark there, and the two would run together. */
  const spaced = (o, t) => (o.done && t ? (/[\u4e00-\u9fff]$/.test(o.done) ? "，" : /\w$/.test(o.done) ? ", " : " ") : "") + t.trimStart();
  function hear(o, samples) {
    const was = o.hyp;
    let settled = false;
    if (!o.s) {
      o.r = model ??= load();
      o.s = so.createOnlineStream(o.r);
    }
    so.acceptWaveformOnline(o.s, { samples, sampleRate: 16000 });
    while (so.isOnlineStreamReady(o.r, o.s)) {
      so.decodeOnlineStream(o.r, o.s);
      if (!so.isEndpoint(o.r, o.s)) continue;
      const t = text(o);
      if (t) [o.done, settled] = [o.done + spaced(o, t), true];
      so.reset(o.r, o.s);
    }
    o.hyp = spaced(o, text(o));
    return settled || o.hyp !== was;
  }

  return {
    open(hints) {
      const now = [...new Set(hints.map(clean).filter((w) => w.length > 1))];
      if (now.some((w) => !words.includes(w))) {
        words = [...new Set([...now, ...words])].slice(0, KEEP);
        model = null; // a recording still using it holds its own
        gc(); // the ~200 MB behind it are invisible to V8, which would let them pile up
      }
      return { done: "", hyp: "" }; // the model comes with the first sound: what gc() let go of is freed only after this tick
    },
    hear,
    // The last words come out only once it has heard a good second past them
    finish: (o) => void hear(o, new Float32Array(16000 * 2.5)),
    free: () => {}, // with the garbage
  };
}

/** sentencepiece's .model as the "piece<tab>score" lines sherpa-onnx wants. It's a protobuf: field 1, repeated, is a
 *  piece {1: its text, 2: its score, a float}. */
function bpeVocab(b) {
  let at = 0;
  const varint = () => {
    let n = 0;
    for (let k = 1; ; k *= 128) {
      const c = b[at++];
      n += (c & 127) * k;
      if (c < 128) return n;
    }
  };
  /** Each field up to `end`: its number, and where its content is. */
  const fields = (end, fn) => {
    while (at < end) {
      const tag = varint();
      const n = (tag & 7) === 2 ? varint() : 0;
      const from = at;
      if ((tag & 7) === 0) varint();
      else at += { 1: 8, 2: n, 5: 4 }[tag & 7];
      const next = at;
      fn(tag >> 3, from, next);
      at = next;
    }
  };
  let out = "";
  fields(b.length, (f, from, to) => {
    if (f !== 1) return;
    let piece = "";
    let score = 0;
    at = from;
    fields(to, (g, a, z) => {
      if (g === 1) piece = b.toString("utf8", a, z);
      else if (g === 2) score = b.readFloatLE(a);
    });
    out += `${piece}\t${score}\n`;
  });
  return out;
}

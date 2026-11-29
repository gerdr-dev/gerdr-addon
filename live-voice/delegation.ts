export type LiveProtocol = "openai" | "chatgpt";

export function liveProtocol(header: string | undefined, sessionId: unknown): LiveProtocol {
  if (header === "openai" || header === "chatgpt") return header;
  // Older SubHub builds return the ChatGPT call ID as the session ID.
  return typeof sessionId === "string" && sessionId.startsWith("rtc_") ? "chatgpt" : "openai";
}

export type LiveEvent = {
  type?: string;
  event_id?: string;
  delta?: string;
  start_ms?: number;
  offset_ms?: number;
  delegation?: { id?: string; target?: string };
  item?: {
    id?: string;
    type?: string;
    target?: string;
    content?: { type?: string; text?: string }[];
  };
};

export type Commentary =
  | { type: "session.commentary.append" | "session.thinking.append"; event_id: string; delegation_id: string | null; content: string }
  | { type: "session.instructions.append"; event_id: string; delegation_id: null; content: string }
  | { type: "session.context.append"; channel?: "speakable" | "commentary"; content: { type: "input_text"; text: string }[] }
  | { type: "delegation.context.append"; delegation_item_id: string; channel: "speakable" | "commentary"; content: { type: "input_text"; text: string }[] };

type Request = { source: "public"; id: string; cutoff: number; deadline: number } | { source: "codex"; id: string; text: string };

const SETTLE_MS = 650;
const MAX_WAIT_MS = 2_500;
const TIMELINE_TOLERANCE_MS = 1_000;
const PROGRESS_INTERVAL_MS = 18_000;
const INITIAL_PROGRESS_DELAY_MS = 1_500;
const VOICE_FRAME_BYTES = 500;

type Reply = { text: string; final: string; stopReason: string };

type Options = {
  protocol(): LiveProtocol;
  send(text: string): Promise<void>;
  reply(): Promise<Reply>;
  speak(event: Commentary): boolean;
  missingTranscript: string;
  sendFailed: string;
  replyUnavailable: string;
  needsInput: string;
};

/** Each event carries at most 500 bytes. Keep UTF-8 characters intact across frames. */
export function* voiceFrames(text: string) {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder();
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + VOICE_FRAME_BYTES, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    yield decoder.decode(bytes.subarray(start, end));
    start = end;
  }
}

export function bindConversation(options: Options) {
  const seen = new Set<string>();
  const spoken = new WeakMap<Request, { last: string; final: boolean }>();
  let fragments: { text: string; start: number }[] = [];
  const requests: Request[] = [];
  let awaitingReply: Request | undefined;
  let sending: Request | undefined;
  let turnPending = false;
  let reading = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let eventNumber = 0;
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingProgress: { request: Request; text: string } | undefined;
  let lastProgressAt = -Infinity;
  let requestStartedAt = 0;

  function sendVoice(request: Request | undefined, content: string, speakable: boolean) {
    if (disposed) return false;
    if (options.protocol() === "chatgpt") {
      const parts = [{ type: "input_text" as const, text: content }];
      const channel = speakable ? "speakable" : "commentary";
      return options.speak(
        request
          ? { type: "delegation.context.append", delegation_item_id: request.id, channel, content: parts }
          : { type: "session.context.append", channel, content: parts },
      );
    }
    return options.speak({
      type: speakable ? "session.commentary.append" : "session.thinking.append",
      event_id: `gerdr_voice_${++eventNumber}`,
      delegation_id: request?.id ?? null,
      content,
    });
  }

  function speak(request: Request | undefined, text: string, final = false) {
    const content = text.trim();
    if (disposed || !content) return;
    const previous = request ? spoken.get(request) : undefined;
    const normalized = content.replace(/[\p{P}\s]+/gu, "").toLowerCase();
    if (request && previous?.last === normalized) {
      if (final) previous.final = true;
      return;
    }
    for (const frame of voiceFrames(content)) {
      if (!sendVoice(request, frame, true)) return;
    }
    if (request) spoken.set(request, { last: normalized, final: final || !!previous?.final });
  }

  function clearProgress() {
    clearTimeout(progressTimer);
    progressTimer = undefined;
    pendingProgress = undefined;
  }

  function queueProgress(text: string) {
    const request = sending ?? awaitingReply;
    if (disposed || !request || !text.trim() || spoken.get(request)?.final) return;
    pendingProgress = { request, text };
    if (progressTimer !== undefined) return;
    const due = Math.max(lastProgressAt + PROGRESS_INTERVAL_MS, requestStartedAt + INITIAL_PROGRESS_DELAY_MS);
    progressTimer = setTimeout(
      () => {
        const progress = pendingProgress;
        clearProgress();
        if (!progress || (sending ?? awaitingReply) !== progress.request || spoken.get(progress.request)?.final) return;
        const frame = voiceFrames(progress.text.trim()).next().value;
        if (frame && sendVoice(progress.request, frame, false)) lastProgressAt = Date.now();
      },
      Math.max(0, due - Date.now()),
    );
  }

  function arm() {
    clearTimeout(timer);
    const request = requests[0];
    if (!request || sending || disposed) return;
    const delay = request.source === "codex" ? 0 : Math.max(0, Math.min(SETTLE_MS, request.deadline - Date.now()));
    timer = setTimeout(() => void dispatch(), delay);
  }

  async function dispatch() {
    const request = requests[0];
    if (!request || sending || disposed) return;
    let text: string;
    if (request.source === "codex") {
      // Codex sends the authoritative transcript with the delegation. Its separate
      // speech fragments can arrive late or repeat the text of a finished turn.
      text = request.text;
    } else {
      const { cutoff, deadline } = request;
      text = fragments
        .filter((fragment) => fragment.start <= cutoff)
        .map((fragment) => fragment.text)
        .join("")
        .trim();
      if (!text && Date.now() < deadline) {
        arm();
        return;
      }
      if (text) fragments = fragments.filter((fragment) => fragment.start > cutoff);
    }
    requests.shift();
    if (!text) {
      speak(request, options.missingTranscript);
      arm();
      return;
    }

    clearProgress();
    requestStartedAt = Date.now();
    sending = request;
    try {
      await options.send(text);
      if (disposed) return;
      awaitingReply = request;
    } catch {
      speak(request, options.sendFailed);
    } finally {
      sending = undefined;
      if (!awaitingReply) turnPending = false;
      arm();
      void readReply();
    }
  }

  function firstEvent(id: unknown) {
    if (typeof id !== "string" || !id || seen.has(id)) return false;
    seen.add(id);
    return true;
  }

  function receive(event: LiveEvent) {
    if (disposed) return;
    if (options.protocol() === "chatgpt") {
      if (event.type !== "delegation.created") return;
      const item = event.item;
      if (item?.type !== "delegation" || item.target !== "client" || !item.id || !firstEvent(item.id)) return;
      const text = Array.isArray(item.content)
        ? item.content
            .filter((part) => part?.type === "input_text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("")
            .trim()
        : "";
      requests.push({ source: "codex", id: item.id, text });
      arm();
      return;
    }
    if (event.type === "session.input_transcript.delta") {
      if (typeof event.delta !== "string" || typeof event.start_ms !== "number" || !Number.isFinite(event.start_ms) || !firstEvent(event.event_id)) return;
      const start = event.start_ms;
      // Bound the unsubmitted transcript to the recent conversation.
      fragments = fragments.filter((fragment) => fragment.start >= start - 60_000);
      fragments.push({ text: event.delta, start });
      const request = requests[0];
      if (request?.source === "public" && start <= request.cutoff) arm();
      return;
    }
    if (event.type !== "session.delegation.created") return;
    const id = event.delegation?.id;
    if (event.delegation?.target !== "client" || !id || typeof event.offset_ms !== "number" || !Number.isFinite(event.offset_ms) || !firstEvent(id)) return;
    const cutoff = event.offset_ms + TIMELINE_TOLERANCE_MS;
    const previous = requests.at(-1);
    // Adjacent public delegation events before the same transcript settles represent one message.
    const next = { source: "public" as const, id, cutoff, deadline: Date.now() + MAX_WAIT_MS };
    if (previous?.source === "public") {
      next.cutoff = Math.max(cutoff, previous.cutoff);
      next.deadline = previous.deadline;
      requests[requests.length - 1] = next;
    } else {
      requests.push(next);
    }
    arm();
  }

  async function readReply() {
    if (disposed || sending || reading || !awaitingReply || !turnPending) return;
    turnPending = false;
    const request = awaitingReply;
    if (spoken.get(request)?.final) {
      awaitingReply = undefined;
      return;
    }
    reading = true;
    try {
      const reply = await options.reply();
      if (request !== awaitingReply || sending || !reply.stopReason) return;
      // An empty stop reason means the last user message is still queued or running.
      awaitingReply = undefined;
      if (!spoken.get(request)?.final) speak(request, reply.final.trim() || reply.text.trim() || options.replyUnavailable);
    } catch {
      if (request === awaitingReply && !sending) {
        awaitingReply = undefined;
        speak(request, options.replyUnavailable);
      }
    } finally {
      reading = false;
      if (turnPending) void readReply();
    }
  }

  return {
    receive,
    report({ text, final }: { text: string; final?: boolean }) {
      speak(sending ?? awaitingReply, text, final);
      if (final) clearProgress();
    },
    progress: queueProgress,
    turnEnded() {
      clearProgress();
      if (!sending && !awaitingReply) return;
      turnPending = true;
      void readReply();
    },
    waitingForInput(detail?: string) {
      clearProgress();
      const request = sending ?? awaitingReply;
      if (request) speak(request, detail?.trim() ? options.needsInput + " " + detail.trim() : options.needsInput);
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
      clearProgress();
    },
  };
}

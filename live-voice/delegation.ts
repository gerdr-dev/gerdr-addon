export type LiveEvent = {
  type?: string;
  event_id?: string;
  delta?: string;
  start_ms?: number;
  offset_ms?: number;
  delegation?: { id?: string; target?: string };
};

export type Commentary = {
  type: "session.commentary.append";
  event_id: string;
  delegation_id: string;
  content: string;
};

const SETTLE_MS = 650;
const MAX_WAIT_MS = 2_500;
const TIMELINE_TOLERANCE_MS = 1_000;

type Reply = { text: string; final: string; stopReason: string };

type Options = {
  send(text: string): Promise<void>;
  reply(): Promise<Reply>;
  speak(event: Commentary): void;
  missingTranscript: string;
  sendFailed: string;
  replyUnavailable: string;
  needsInput: string;
};

function shortSpokenResult(text: string) {
  // The byte cap also bounds tokens, including for text with unusually dense tokenization.
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= 430) return text;
  return (
    new TextDecoder()
      .decode(bytes.subarray(0, 430))
      .replace(/\uFFFD$/, "")
      .trimEnd() + "…"
  );
}

export function bindConversation(options: Options) {
  const seen = new Set<string>();
  let fragments: { text: string; start: number }[] = [];
  let request: { id: string; cutoff: number; deadline: number } | undefined;
  let awaitingReply: string | undefined;
  let sending: string | undefined;
  let turnPending = false;
  let reading = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let eventNumber = 0;

  function speak(id: string, text: string) {
    if (!disposed && text) {
      options.speak({
        type: "session.commentary.append",
        event_id: `gerdr_voice_${++eventNumber}`,
        delegation_id: id,
        content: shortSpokenResult(text),
      });
    }
  }

  function arm() {
    clearTimeout(timer);
    if (request && !sending) timer = setTimeout(() => void dispatch(), Math.max(0, Math.min(SETTLE_MS, request.deadline - Date.now())));
  }

  async function dispatch() {
    if (!request || sending || disposed) return;
    const { id, cutoff, deadline } = request;
    const matching = fragments.filter((fragment) => fragment.start <= cutoff);
    const text = matching
      .map((fragment) => fragment.text)
      .join("")
      .trim();
    if (!text && Date.now() < deadline) {
      arm();
      return;
    }
    request = undefined;
    if (!text) {
      speak(id, options.missingTranscript);
      return;
    }
    fragments = fragments.filter((fragment) => fragment.start > cutoff);

    sending = id;
    try {
      await options.send(text);
      if (disposed) return;
      awaitingReply = id;
    } catch {
      speak(id, options.sendFailed);
    } finally {
      sending = undefined;
      if (!awaitingReply) turnPending = false;
      arm();
      void readReply();
    }
  }

  function receive(event: LiveEvent) {
    if (disposed) return;
    if (event.type !== "session.input_transcript.delta" && event.type !== "session.delegation.created") return;
    const id = event.type === "session.delegation.created" ? event.delegation?.id : event.event_id;
    if (!id || seen.has(id)) return;
    seen.add(id);

    if (event.type === "session.input_transcript.delta") {
      if (typeof event.delta !== "string" || typeof event.start_ms !== "number" || !Number.isFinite(event.start_ms)) return;
      const start = event.start_ms;
      // Bound the unsubmitted transcript to the recent conversation.
      fragments = fragments.filter((fragment) => fragment.start >= start - 60_000);
      fragments.push({ text: event.delta, start });
      if (request && start <= request.cutoff) arm();
      return;
    }
    if (event.delegation?.target !== "client" || typeof event.offset_ms !== "number" || !Number.isFinite(event.offset_ms)) return;
    const cutoff = event.offset_ms + TIMELINE_TOLERANCE_MS;
    // Adjacent delegation events before the same transcript settles represent a single user message.
    request = { id, cutoff: Math.max(cutoff, request?.cutoff ?? 0), deadline: request?.deadline ?? Date.now() + MAX_WAIT_MS };
    arm();
  }

  async function readReply() {
    if (disposed || sending || reading || !awaitingReply || !turnPending) return;
    turnPending = false;
    const id = awaitingReply;
    reading = true;
    try {
      const reply = await options.reply();
      if (id !== awaitingReply || sending || !reply.stopReason) return;
      // An empty stop reason means the last user message is still queued or running.
      awaitingReply = undefined;
      speak(id, reply.final.trim() || reply.text.trim() || options.replyUnavailable);
    } catch {
      if (id === awaitingReply && !sending) {
        awaitingReply = undefined;
        speak(id, options.replyUnavailable);
      }
    } finally {
      reading = false;
      if (turnPending) void readReply();
    }
  }

  return {
    receive,
    turnEnded() {
      if (!sending && !awaitingReply) return;
      turnPending = true;
      void readReply();
    },
    waitingForInput() {
      const id = awaitingReply ?? sending;
      if (id) speak(id, options.needsInput);
    },
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

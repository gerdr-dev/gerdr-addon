import type { LiveEvent } from "./delegation";

type Line = { who: "caller" | "ai"; text: string; delegated?: boolean };

const MAX_CHARS = 12_000;

/**
 * What was said on a call, from the events the data channel brings, and what was delegated to the agent (marked,
 * since the agent already has it). The ChatGPT channel ends each turn with turn.done {turn: {id, role, transcript}},
 * and a delegation names the caller's turn it came from (user_bidi_turn_id): those are used when they come.
 * Otherwise (the OpenAI channel) any "...transcript...delta" counts. Types seen are kept to explain an empty transcript.
 */
export type Turn = { id: string; who: Line["who"]; text: string };

/**
 * onTurn: each turn as it ends (turn.done), for showing the call live in the conversation. onPartial: a turn still
 * being said, its text so far, on every turn.created / turn.delta that has some (live captions; the caller throttles).
 */
export function recordTranscript(options: { onTurn?(turn: Turn): void; onPartial?(turn: Turn): void } = {}) {
  const lines: Line[] = [];
  // ChatGPT channel: whole turns in order, and which caller turns were delegated
  const turns: (Line & { id: string; done?: boolean })[] = [];
  const delegatedTurns = new Set<string>();
  const seen = new Set<string>();
  const types = new Set<string>();
  const startedAt = Date.now();

  function add(who: Line["who"], text: string, delegated = false) {
    if (!text) return;
    const last = lines.at(-1);
    if (last && last.who === who && !!last.delegated === delegated && !delegated) last.text += text;
    else lines.push({ who, text, delegated });
  }

  function receive(event: LiveEvent & Record<string, unknown>) {
    const type = typeof event?.type === "string" ? event.type : "";
    if (!type) return;
    types.add(type);
    const id = typeof event.event_id === "string" ? event.event_id : "";
    if (id) {
      if (seen.has(id)) return;
      seen.add(id);
    }
    // A turn starts with turn.created, grows with turn.delta and ends with turn.done (its whole text). A turn cut
    // off by hanging up never gets its turn.done: keep what turn.delta brought so far.
    if (type === "turn.created" || type === "turn.done") {
      const turn = (event as any).turn;
      if (!turn || typeof turn.id !== "string" || (turn.role !== "user" && turn.role !== "assistant")) return;
      const text = typeof turn.transcript === "string" ? turn.transcript : "";
      const known = turns.find((t) => t.id === turn.id);
      let entry = known;
      if (!entry) {
        entry = { id: turn.id, who: turn.role === "user" ? "caller" : "ai", text };
        turns.push(entry);
      }
      if (type === "turn.done") {
        entry.text = text;
        entry.done = true;
        if (text.trim()) options.onTurn?.({ id: entry.id, who: entry.who, text: text.trim() });
      } else if (!known && entry.text.trim()) options.onPartial?.({ id: entry.id, who: entry.who, text: entry.text.trim() });
      return;
    }
    if (type === "turn.delta") {
      const known = turns.find((t) => t.id === (event as any).turn_id);
      if (known && typeof event.delta === "string") {
        known.text += event.delta;
        if (!known.done && known.text.trim()) options.onPartial?.({ id: known.id, who: known.who, text: known.text.trim() });
      }
      return;
    }
    if (type === "delegation.created" && typeof (event.item as any)?.user_bidi_turn_id === "string") {
      delegatedTurns.add((event.item as any).user_bidi_turn_id);
    }
    if (type === "delegation.created" && event.item?.type === "delegation") {
      const text = (event.item.content ?? [])
        .filter((part) => part?.type === "input_text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("")
        .trim();
      if (text) add("caller", text, true);
      return;
    }
    if (!/transcript/.test(type) || !/delta$/.test(type) || typeof event.delta !== "string") return;
    add(/input/.test(type) ? "caller" : "ai", event.delta);
  }

  return {
    receive,
    /** The call as a message for the agent, or "" when nothing the agent hasn't seen was said. */
    message(labels: { header: string; note: string; caller: string; ai: string; delegated: string }) {
      const source: Line[] = turns.length ? turns.map((turn) => ({ ...turn, delegated: turn.who === "caller" && delegatedTurns.has(turn.id) })) : lines;
      const spoken = source.map((line) => ({ ...line, text: line.text.replace(/\s+/g, " ").trim() })).filter((line) => line.text);
      if (!spoken.some((line) => line.who === "caller" && !line.delegated)) return "";
      let body = spoken
        .map((line) => `${line.who === "caller" ? labels.caller : labels.ai}${line.delegated ? labels.delegated : ""}: ${line.text}`)
        .join("\n");
      if (body.length > MAX_CHARS) body = "…\n" + body.slice(body.length - MAX_CHARS);
      const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
      return `${labels.header.replace("{minutes}", String(minutes))}\n${labels.note}\n\n${body}`;
    },
    empty: () => lines.length === 0 && turns.length === 0,
    /** Turns cut off by hanging up (no turn.done): what was said of them so far. */
    unfinished: (): Turn[] =>
      turns.filter((t) => !t.done && t.text.trim()).map((t) => ({ id: t.id, who: t.who, text: t.text.trim() })),
    /** How many times the caller said something that wasn't delegated (the agent hasn't acted on it). */
    callerTurns: () =>
      turns.length
        ? turns.filter((t) => t.who === "caller" && t.text.trim() && !delegatedTurns.has(t.id)).length
        : lines.filter((l) => l.who === "caller" && !l.delegated && l.text.trim()).length,
    seconds: () => Math.round((Date.now() - startedAt) / 1000),
    types: () => [...types].join(", "),
  };
}

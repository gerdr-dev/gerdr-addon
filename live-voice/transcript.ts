import type { LiveEvent } from "./delegation";

type Line = { who: "caller" | "ai"; text: string; delegated?: boolean };

const MAX_CHARS = 12_000;

/**
 * What was said on a call, from the events the data channel brings, and what was delegated to the agent (marked,
 * since the agent already has it). The ChatGPT channel ends each turn with turn.done {turn: {id, role, transcript}},
 * and a delegation names the caller's turn it came from (user_bidi_turn_id): those are used when they come.
 * Otherwise (the OpenAI channel) any "...transcript...delta" counts. Types seen are kept to explain an empty transcript.
 */
export function recordTranscript() {
  const lines: Line[] = [];
  // ChatGPT channel: whole turns in order, and which caller turns were delegated
  const turns: (Line & { id: string })[] = [];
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
    if (type === "turn.done") {
      const turn = (event as any).turn;
      if (turn && typeof turn.transcript === "string" && (turn.role === "user" || turn.role === "assistant")) {
        turns.push({ id: String(turn.id ?? ""), who: turn.role === "user" ? "caller" : "ai", text: turn.transcript });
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
    seconds: () => Math.round((Date.now() - startedAt) / 1000),
    types: () => [...types].join(", "),
  };
}

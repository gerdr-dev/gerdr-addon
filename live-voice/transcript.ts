import type { LiveEvent } from "./delegation";

type Line = { who: "caller" | "ai"; text: string; delegated?: boolean };

const MAX_CHARS = 12_000;

/**
 * What was said on a call, from the events the data channel brings: the caller's speech (input transcript), the
 * voice model's (output transcript), and what was delegated to the agent (marked, since the agent already has it).
 * Event names differ between the OpenAI and ChatGPT channels, so any "...transcript...delta" counts; types seen
 * are kept to explain an empty transcript.
 */
export function recordTranscript() {
  const lines: Line[] = [];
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
      const spoken = lines.map((line) => ({ ...line, text: line.text.replace(/\s+/g, " ").trim() })).filter((line) => line.text);
      if (!spoken.some((line) => line.who === "caller" && !line.delegated)) return "";
      let body = spoken
        .map((line) => `${line.who === "caller" ? labels.caller : labels.ai}${line.delegated ? labels.delegated : ""}: ${line.text}`)
        .join("\n");
      if (body.length > MAX_CHARS) body = "…\n" + body.slice(body.length - MAX_CHARS);
      const minutes = Math.max(1, Math.round((Date.now() - startedAt) / 60_000));
      return `${labels.header.replace("{minutes}", String(minutes))}\n${labels.note}\n\n${body}`;
    },
    empty: () => lines.length === 0,
    seconds: () => Math.round((Date.now() - startedAt) / 1000),
    types: () => [...types].join(", "),
  };
}

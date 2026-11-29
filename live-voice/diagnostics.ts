/**
 * Which data channel events a call brought: each type with a count and its first two payloads (cut short). Emitted as
 * a Gerdr event when the call ends (`gerdr event list --on 'live-voice/call.events'`), to learn what a channel sends
 * (the ChatGPT channel's transcript events are not documented).
 */
export function recordEvents() {
  const types = new Map<string, { count: number; samples: string[] }>();
  const startedAt = Date.now();
  return {
    receive(event: unknown) {
      const type = typeof (event as any)?.type === "string" ? (event as any).type : "(no type)";
      const entry = types.get(type) ?? { count: 0, samples: [] };
      entry.count++;
      if (entry.samples.length < 2) {
        try {
          entry.samples.push(JSON.stringify(event).slice(0, 800));
        } catch {}
      }
      types.set(type, entry);
    },
    summary(protocol: string) {
      return {
        protocol,
        seconds: Math.round((Date.now() - startedAt) / 1000),
        types: Object.fromEntries(types),
      };
    },
  };
}

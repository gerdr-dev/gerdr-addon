export const LINES_PER_VOICE = 4;
export const WAVE_WIDTH = 360;
export const AXIS_Y = 78;

const IDLE_SPEED = 1.1;

type VoiceMotion = { level: number; phase: number };
const rest: VoiceMotion = { level: 0, phase: 0 };

export function createWaveMotion() {
  return { local: { ...rest }, remote: { ...rest }, last: undefined as number | undefined };
}

function advanceVoice(voice: VoiceMotion, level: number, dt: number, reduced: boolean) {
  // Time-based envelopes preserve their speed at 30, 60, and 120 Hz. A longer
  // release lets syllables blend into one another without snapping to silence.
  const previous = voice.level;
  const timeConstant = level > previous ? 85 : 285;
  voice.level += (level - previous) * -Math.expm1(-dt / timeConstant);
  // Keep drifting slowly in silence, like a calm sea, and speed up with the voice.
  if (!reduced) voice.phase += (dt / 1000) * (IDLE_SPEED + (5.1 * (previous + voice.level)) / 2);
}

export function advanceWave(motion: ReturnType<typeof createWaveMotion>, local: number, remote: number, now: number, reduced: boolean) {
  const dt = Math.max(0, Math.min(50, now - (motion.last ?? now - 16)));
  motion.last = now;
  advanceVoice(motion.local, local, dt, reduced);
  advanceVoice(motion.remote, remote, dt, reduced);
}

export function wavePath(line: number, motion?: ReturnType<typeof createWaveMotion>) {
  const remote = line >= LINES_PER_VOICE;
  const layer = line % LINES_PER_VOICE;
  const direction = remote ? -1 : 1;
  const voice = (remote ? motion?.remote : motion?.local) ?? rest;
  // A gentle swell keeps the silent wave breathing instead of sliding as one fixed shape.
  const height = (15 + 3.5 * Math.sin(voice.phase * 0.45 + layer * 0.8) + 62 * voice.level) * (1 - layer * 0.14);
  const phase = direction * voice.phase;
  let path = "";
  for (let step = 0; step <= 64; step++) {
    const x = step / 64;
    const envelope = Math.sin(Math.PI * x) ** 1.4;
    const horizontal = remote ? 1 - x : x;
    const main = Math.sin(10.2 * horizontal + phase + layer * 0.56);
    const detail = Math.sin(17.6 * horizontal - phase * 0.73 + layer * 0.9);
    const y = AXIS_Y + direction * envelope * height * (0.12 + main * 0.6 + detail * 0.27);
    path += `${step === 0 ? "M" : "L"}${(x * WAVE_WIDTH).toFixed(1)},${y.toFixed(1)}`;
  }
  return path;
}

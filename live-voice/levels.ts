type Levels = { local: number; remote: number };

const silence: Levels = { local: 0, remote: 0 };
const SAMPLE_MS = 80;

export function displayLevel(rms: number) {
  // Speech at -50 dBFS is audible, even though its linear amplitude is only 0.003.
  const db = 20 * Math.log10(rms);
  return Math.max(0, Math.min(1, (db + 60) / 48));
}

type AudioStat = {
  id: string;
  type: string;
  kind?: string;
  mediaType?: string;
  audioLevel?: number;
  totalAudioEnergy?: number;
  totalSamplesDuration?: number;
};

export function watchPeerLevels(peer: RTCPeerConnection) {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let updatedAt = -Infinity;
  let levels = silence;
  let previous = new Map<string, AudioStat>();

  async function sample() {
    try {
      const report = await peer.getStats();
      if (stopped) return;
      const next = { ...silence };
      const current = new Map<string, AudioStat>();
      report.forEach((stat: AudioStat) => {
        if ((stat.kind ?? stat.mediaType) !== "audio") return;
        const side = stat.type === "media-source" ? "local" : stat.type === "inbound-rtp" ? "remote" : undefined;
        if (!side) return;
        current.set(stat.id, stat);
        const prior = previous.get(stat.id);
        const seconds = (stat.totalSamplesDuration ?? 0) - (prior?.totalSamplesDuration ?? 0);
        const energy = (stat.totalAudioEnergy ?? 0) - (prior?.totalAudioEnergy ?? 0);
        const rms = prior && seconds > 0 && energy >= 0 ? Math.sqrt(energy / seconds) : 0;
        next[side] = Math.max(next[side], rms, stat.audioLevel ?? 0);
      });
      previous = current;
      levels = next;
      updatedAt = performance.now();
    } catch {
      // Some WebViews have media tracks but cannot supply the audio statistics.
      levels = silence;
    } finally {
      if (!stopped) timer = setTimeout(() => void sample(), SAMPLE_MS);
    }
  }
  void sample();

  return {
    read: () => (performance.now() - updatedAt < SAMPLE_MS * 4 ? levels : silence),
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

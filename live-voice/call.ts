import type { Commentary, LiveEvent } from "./delegation";
import { displayLevel, watchPeerLevels } from "./levels";

export type CallIssue = "microphone" | "signaling" | "disconnected" | "server" | "unconfirmed";

type CallOptions = {
  audio: HTMLAudioElement;
  exchange(sdp: string): Promise<string>;
  ready(): void;
  event?(event: LiveEvent): void;
  playbackBlocked(blocked: boolean): void;
  warning(issue: CallIssue): void;
  ended(issue?: CallIssue): void;
};

function waitForIce(peer: RTCPeerConnection, signal: AbortSignal) {
  if (peer.iceGatheringState === "complete") return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      peer.removeEventListener("icegatheringstatechange", check);
      signal.removeEventListener("abort", cancel);
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      if (peer.iceGatheringState === "complete") finish();
    };
    const cancel = () => finish(new Error("Call ended"));
    const timer = setTimeout(() => finish(new Error("ICE gathering timed out")), 10_000);
    peer.addEventListener("icegatheringstatechange", check);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

function meterContext() {
  try {
    const context = new AudioContext();
    void context.resume().catch(() => {});
    return context;
  } catch {
    return undefined;
  }
}

function meter(context: AudioContext | undefined, stream: MediaStream) {
  if (!context) return;
  try {
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    const source = context.createMediaStreamSource(stream);
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);

    return () => {
      if (context.state !== "running") return 0;
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      return Math.sqrt(energy / samples.length);
    };
  } catch {
    return undefined;
  }
}

export function openCall(options: CallOptions) {
  const { audio } = options;
  const abort = new AbortController();
  let microphone: MediaStream | undefined;
  let peer: RTCPeerConnection | undefined;
  let events: RTCDataChannel | undefined;
  // Unlock Web Audio while the start button’s user gesture is still active.
  const context = meterContext();
  let peerLevels: ReturnType<typeof watchPeerLevels> | undefined;
  let localLevel: (() => number) | undefined;
  let remoteLevel: (() => number) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let closing = false;
  let muted = false;
  let mediaReleased = false;

  function releaseMedia() {
    if (mediaReleased) return;
    mediaReleased = true;
    microphone?.getTracks().forEach((track) => track.stop());
    audio.pause();
    audio.srcObject = null;
    peerLevels?.stop();
    void context?.close().catch(() => {});
  }

  function dispose() {
    if (abort.signal.aborted) return;
    abort.abort();
    clearTimeout(timer);
    clearTimeout(disconnectTimer);
    releaseMedia();
    peer?.close();
  }

  function finish(issue?: CallIssue) {
    if (abort.signal.aborted) return;
    dispose();
    options.ended(issue);
  }

  function end() {
    if (closing || abort.signal.aborted) return;
    closing = true;
    releaseMedia();
    clearTimeout(timer);
    clearTimeout(disconnectTimer);
    if (!started || events?.readyState !== "open") return finish();
    // Wait for the final event with the transport open, after releasing the mic and speaker.
    timer = setTimeout(() => finish("unconfirmed"), 8_000);
    try {
      events.send(JSON.stringify({ type: "session.close" }));
    } catch {
      finish("unconfirmed");
    }
  }

  async function play() {
    if (!audio.srcObject || closing || abort.signal.aborted) return;
    void context?.resume().catch(() => {});
    let blocked = false;
    try {
      await audio.play();
    } catch {
      blocked = true;
    }
    if (!closing && !abort.signal.aborted) options.playbackBlocked(blocked);
  }

  async function connect() {
    let issue: CallIssue = "microphone";
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (abort.signal.aborted) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      microphone = stream;
      localLevel = meter(context, stream);
      issue = "signaling";

      const connection = new RTCPeerConnection();
      peer = connection;
      connection.ontrack = ({ track }) => {
        if (track.kind !== "audio" || closing || abort.signal.aborted) return;
        const remote = new MediaStream([track]);
        remoteLevel = meter(context, remote);
        audio.srcObject = remote;
        void play();
      };
      connection.onconnectionstatechange = () => {
        clearTimeout(disconnectTimer);
        if (abort.signal.aborted) return;
        const state = connection.connectionState;
        if (state === "failed") finish(closing ? "unconfirmed" : "disconnected");
        if (state === "disconnected" && !closing) {
          disconnectTimer = setTimeout(() => finish("disconnected"), 8_000);
        }
      };
      for (const track of stream.getAudioTracks()) connection.addTrack(track, stream);
      const channel = connection.createDataChannel("oai-events");
      events = channel;
      channel.onmessage = ({ data }) => {
        if (abort.signal.aborted || typeof data !== "string") return;
        let event: LiveEvent | null;
        try {
          event = JSON.parse(data);
        } catch {
          return;
        }
        switch (event?.type) {
          case "session.started":
            if (closing || started) return;
            started = true;
            peerLevels = watchPeerLevels(connection);
            clearTimeout(timer);
            options.ready();
            break;
          case "session.closed":
            finish();
            break;
          case "error":
            if (closing) finish("unconfirmed");
            else if (started) options.warning("server");
            else finish("server");
            break;
          default:
            if (event && started && !closing) options.event?.(event);
        }
      };
      channel.onclose = () => finish(closing ? "unconfirmed" : "disconnected");

      const offer = await connection.createOffer();
      await connection.setLocalDescription(offer);
      await waitForIce(connection, abort.signal);
      if (abort.signal.aborted) return;
      const sdp = connection.localDescription?.sdp;
      if (!sdp) return finish("signaling");
      const answer = await options.exchange(sdp);
      if (abort.signal.aborted) return;
      timer = setTimeout(() => finish("disconnected"), 20_000);
      await connection.setRemoteDescription({ type: "answer", sdp: answer });
    } catch {
      finish(issue);
    }
  }

  void connect();

  return {
    end,
    dispose,
    play,
    speak(event: Commentary) {
      if (!started || closing || events?.readyState !== "open") return false;
      try {
        events.send(JSON.stringify(event));
        return true;
      } catch {
        options.warning("disconnected");
        return false;
      }
    },
    setMuted(on: boolean) {
      muted = on;
      microphone?.getAudioTracks().forEach((track) => (track.enabled = !on));
    },
    levels() {
      const rtc = peerLevels?.read();
      return {
        local: started && !closing && !muted ? displayLevel(Math.max(localLevel?.() ?? 0, rtc?.local ?? 0)) : 0,
        remote: started && !closing ? displayLevel(Math.max(remoteLevel?.() ?? 0, rtc?.remote ?? 0)) : 0,
      };
    },
  };
}

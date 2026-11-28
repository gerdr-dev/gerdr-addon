/// <reference path="../gerdr.d.ts" />

import { openCall, type CallIssue } from "./call";
import { bindConversation } from "./delegation";

const VOICE_INSTRUCTIONS = "Speak naturally and concisely in the caller’s language.";
const CONVERSATION_INSTRUCTIONS = [
  VOICE_INSTRUCTIONS,
  "You are the voice interface to the caller’s existing Gerdr agent conversation.",
  "Delegate substantive requests, questions about their work, and follow-up instructions to the client. The existing agent has the conversation history and handles all tools and work.",
  "Wait for the client’s result when the request depends on that agent. Keep brief natural acknowledgements, and never claim the agent started or finished work before receiving confirmation.",
  "Read back results in your own concise words. If the client says it did not catch the request, ask the caller to repeat it.",
].join(" ");

type Phase = "idle" | "connecting" | "connected" | "closing";

const LINES_PER_VOICE = 4;
const WAVE_WIDTH = 360;
const AXIS_Y = 78;

function wavePath(line: number, volume: number, time: number) {
  const remote = line >= LINES_PER_VOICE;
  const layer = line % LINES_PER_VOICE;
  const direction = remote ? -1 : 1;
  const height = (22 + volume * 52) * (1 - layer * 0.14);
  let path = "";
  for (let step = 0; step <= 72; step++) {
    const x = step / 72;
    const envelope = Math.sin(Math.PI * x) ** 1.7;
    const phase = x * (8.6 + layer * 0.36) + direction * time + layer * 0.55;
    const y = AXIS_Y + direction * envelope * height * (0.26 + 0.67 * Math.sin(phase));
    path += `${step === 0 ? "M" : "L"}${step * 5},${y.toFixed(1)}`;
  }
  return path;
}

export default defineAddon({
  setup(g) {
    const { React, ui, icons } = g;
    const { useEffect, useRef, useState } = React;
    const zh = g.locale() === "zh";
    const t = (chinese: string, english: string) => (zh ? chinese : english);
    const title = t("实时语音", "Live voice");

    let state = {
      open: false,
      target: undefined as { id: string; title: string; cwd: string } | undefined,
      phase: "idle" as Phase,
      muted: false,
      playbackBlocked: false,
      message: "",
    };
    let call: ReturnType<typeof openCall> | undefined;
    let conversation: ReturnType<typeof bindConversation> | undefined;
    const listeners = new Set<() => void>();
    function update(changes: Partial<typeof state>) {
      state = { ...state, ...changes };
      listeners.forEach((listener) => listener());
    }
    function useView() {
      const [view, setView] = useState(state);
      useEffect(() => {
        const sync = () => setView(state);
        listeners.add(sync);
        sync();
        return () => {
          listeners.delete(sync);
        };
      }, []);
      return view;
    }

    const unsupported = t(
      "当前环境无法进行语音通话。请使用 Gerdr App 或通过 HTTPS 打开。",
      "Voice calls require Gerdr or a browser on HTTPS with WebRTC and microphone support.",
    );
    const issues: Record<CallIssue, string> = {
      microphone: t("无法使用麦克风。请检查权限和输入设备。", "Couldn’t access the microphone. Check your permissions and input device."),
      signaling: t("无法通过 SubHub 建立通话。请检查地址和网络。", "Couldn’t start the call through SubHub. Check the URL and network."),
      disconnected: t("语音连接已断开，可以重新拨打。", "The voice connection was lost. You can call again."),
      server: t("语音服务暂时遇到问题。", "The voice service encountered an error."),
      unconfirmed: t("已断开连接，语音服务未确认通话结束。", "Disconnected before the voice service confirmed the call ended."),
    };

    function explainStatus(status: number) {
      if (status === 401 || status === 403) {
        return t("请检查 SubHub API Key 和分组的模型权限。", "Check your SubHub API Key and its group’s model access.");
      }
      if (status === 404) {
        return t("此 SubHub 地址暂未提供实时语音接口。", "The live voice endpoint is unavailable at this SubHub URL.");
      }
      return t(
        `SubHub 建连失败（HTTP ${status}）。请检查通话模型和上游渠道。`,
        `SubHub couldn’t start the call (HTTP ${status}). Check the Live model and upstream channel.`,
      );
    }

    function start(audio: HTMLAudioElement) {
      if (call || state.phase !== "idle") return;
      const base = g.settings.get<string>("baseUrl")?.trim() ?? "";
      const key = g.settings.get<string>("apiKey")?.trim() ?? "";
      const model = g.settings.get<string>("model")?.trim() || "gpt-live-1.1";
      if (!base || !key) {
        update({
          message: t("先在设置 → 扩展 → 实时语音中填写 SubHub 地址和 API Key。", "Set the SubHub URL and API Key in Settings → Add-ons → Live voice."),
        });
        return;
      }
      let endpoint: string;
      try {
        const url = new URL(base);
        const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
        if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) {
          throw new Error("Invalid base URL");
        }
        const prefix = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
        url.pathname = `${prefix}/v1/live/sessions`;
        endpoint = url.href;
      } catch {
        update({ message: t("请在实时语音设置中填写有效的 SubHub HTTPS 地址。", "Enter a valid SubHub HTTPS URL in Live voice settings.") });
        return;
      }

      if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
        update({ message: unsupported });
        return;
      }

      update({ phase: "connecting", muted: false, playbackBlocked: false, message: "" });
      let rejection = "";
      const target = state.target;
      if (target) {
        conversation = bindConversation({
          send: (text) => g.actions.send(target.id, t("语音转写", "Voice transcript") + "\n" + text),
          reply: () => g.sessions.reply(target.id),
          speak: (event) => call?.speak(event),
          missingTranscript: t("没收到这次请求的转写，请让用户再说一次。", "No transcript arrived for that request. Ask the caller to repeat it."),
          sendFailed: t("无法确认指令已送达原会话。", "Delivery of the request to the Gerdr conversation could not be confirmed."),
          replyUnavailable: t("未收到可播报的回复，请查看原会话。", "No reply is available to read aloud. Check the Gerdr conversation."),
          needsInput: t("Agent 正在原会话等待你处理。", "The agent is waiting for your input in the Gerdr conversation."),
        });
      }
      try {
        call = openCall({
          audio,
          async exchange(sdp) {
            const response = await g.fetch(endpoint, {
              method: "POST",
              headers: { Authorization: `Bearer ${key}` },
              body: {
                session: {
                  model,
                  instructions: target ? CONVERSATION_INSTRUCTIONS : VOICE_INSTRUCTIONS,
                  ...(target && { delegation: { type: "client" } }),
                },
                transport: { type: "webrtc", sdp },
              },
            });
            if (response.status !== 201) {
              rejection = explainStatus(response.status);
              throw new Error("SubHub rejected the call");
            }
            const { transport } = response.json<{ transport?: { type?: string; sdp?: string } }>();
            if (transport?.type !== "webrtc" || typeof transport.sdp !== "string" || !transport.sdp.trim()) {
              throw new Error("Invalid WebRTC answer");
            }
            return transport.sdp;
          },
          ready: () => update({ phase: "connected" }),
          event: conversation?.receive,
          playbackBlocked: (blocked) => update({ playbackBlocked: blocked }),
          warning: (issue) => update({ message: issues[issue] }),
          ended(issue) {
            detachConversation();
            call = undefined;
            update({
              phase: "idle",
              muted: false,
              playbackBlocked: false,
              message: issue ? rejection || issues[issue] : "",
            });
          },
        });
      } catch {
        detachConversation();
        update({ phase: "idle", message: unsupported });
      }
    }

    function detachConversation() {
      conversation?.dispose();
      conversation = undefined;
    }

    function openConversation(sessionId: string) {
      if (state.phase !== "idle") return;
      const target = g.state().sessions.find((session) => session.id === sessionId);
      if (target) update({ open: true, target, message: "" });
    }

    function openStandalone() {
      if (state.phase === "idle") update({ open: true, target: undefined, message: "" });
      else update({ open: true });
    }

    function hangUp() {
      if (!call || state.phase === "closing") return;
      detachConversation();
      update({ phase: "closing", playbackBlocked: false, message: "" });
      call.end();
    }

    function setOpen(open: boolean) {
      if (!open) hangUp();
      update({ open });
    }

    function Wave({ connected }: { connected: boolean }) {
      const svg = useRef<SVGSVGElement | null>(null);
      useEffect(() => {
        if (!svg.current) return;
        const paths = svg.current.querySelectorAll("path");
        let frame = 0;
        let local = 0;
        let remote = 0;
        const reduced = matchMedia("(prefers-reduced-motion: reduce)");
        function draw(now: number) {
          const levels = call?.levels();
          local += ((levels?.local ?? 0) - local) * 0.24;
          remote += ((levels?.remote ?? 0) - remote) * 0.24;
          const time = reduced.matches ? 0 : (now / 620) % (Math.PI * 2);
          paths.forEach((path, line) => {
            const level = line < LINES_PER_VOICE ? local : remote;
            path.setAttribute("d", wavePath(line, level, level > 0.01 ? time : 0));
          });
          frame = requestAnimationFrame(draw);
        }
        if (connected) frame = requestAnimationFrame(draw);
        else paths.forEach((path, line) => path.setAttribute("d", wavePath(line, 0, 0)));
        return () => cancelAnimationFrame(frame);
      }, [connected]);

      return (
        <svg ref={svg} viewBox={`0 0 ${WAVE_WIDTH} ${AXIS_Y * 2}`} className="block w-full" aria-hidden="true">
          <line x1="0" x2={WAVE_WIDTH} y1={AXIS_Y} y2={AXIS_Y} className="stroke-border" strokeDasharray="2 5" />
          {["stroke-brand", "stroke-ok"].map((color, voice) => (
            <g key={color} data-voice={voice === 0 ? "local" : "remote"} className={color} fill="none" strokeLinecap="round">
              {Array.from({ length: LINES_PER_VOICE }, (_, layer) => {
                const line = voice * LINES_PER_VOICE + layer;
                return <path key={layer} d={wavePath(line, 0, 0)} strokeOpacity={1 - layer * 0.17} strokeWidth={layer === 0 ? 2 : 1.25} />;
              })}
            </g>
          ))}
        </svg>
      );
    }

    function CallDialog() {
      const view = useView();
      const audio = useRef<HTMLAudioElement | null>(null);
      const connected = view.phase === "connected";
      const status = {
        idle: t("准备就绪", "Ready to call"),
        connecting: t("正在连接", "Connecting"),
        connected: t("通话中", "In call"),
        closing: t("正在挂断", "Ending call"),
      }[view.phase];
      const micLabel = view.muted ? t("取消静音", "Unmute") : t("静音", "Mute");

      return (
        <ui.Dialog open={view.open} onOpenChange={setOpen}>
          <ui.DialogContent className="gap-5 overflow-y-auto sm:max-w-md max-h-[calc(100dvh-2rem)]">
            <ui.DialogHeader className="items-center text-center sm:text-center">
              <span className="mb-1 grid size-10 place-items-center rounded-2xl bg-brand/10 text-brand">
                <icons.AudioLines className="size-5" />
              </span>
              <ui.DialogTitle>{title}</ui.DialogTitle>
              <ui.DialogDescription className="flex items-center justify-center gap-1.5">
                <span className={ui.cn("size-1.5 rounded-full", connected ? "bg-ok" : view.phase === "idle" ? "bg-muted-foreground" : "bg-warn")} />
                <span role="status">{status}</span>
              </ui.DialogDescription>
              {view.target && (
                <p className="max-w-full truncate text-xs text-muted-foreground" title={view.target.cwd}>
                  {view.target.title || view.target.cwd}
                </p>
              )}
            </ui.DialogHeader>

            <div className="rounded-2xl border bg-muted/30 px-3 pb-3 pt-1 sm:px-4">
              <Wave connected={connected} />
              <div className="flex flex-wrap justify-center gap-x-6 gap-y-1 text-xs font-medium">
                <span className={ui.cn("flex items-center gap-1.5", view.muted ? "text-muted-foreground" : "text-brand")}>
                  {view.muted ? <icons.MicOff className="size-3.5" /> : <icons.Mic className="size-3.5" />}
                  {view.muted ? t("你 · 已静音", "You · muted") : t("你", "You")}
                </span>
                <span className="flex items-center gap-1.5 text-ok">
                  <icons.Volume2 className="size-3.5" />
                  AI
                </span>
              </div>
            </div>

            {view.message && (
              <p role="alert" className="text-center text-xs leading-relaxed text-bad">
                {view.message}
              </p>
            )}
            {view.playbackBlocked && (
              <button type="button" className="mx-auto text-xs font-medium text-brand underline underline-offset-4" onClick={() => void call?.play()}>
                {t("播放通话声音", "Play call audio")}
              </button>
            )}

            <div className="flex flex-wrap justify-center gap-2">
              {view.phase === "idle" ? (
                <ui.Button
                  className="min-w-32 rounded-full"
                  onClick={() => {
                    if (audio.current) start(audio.current);
                  }}
                >
                  <icons.Phone className="size-4" />
                  {t("开始通话", "Start call")}
                </ui.Button>
              ) : (
                <>
                  {connected && (
                    <button
                      type="button"
                      aria-pressed={view.muted}
                      aria-label={t("麦克风静音", "Mute microphone")}
                      className="inline-flex h-9 items-center gap-2 rounded-full border bg-background px-4 text-sm font-medium shadow-xs hover:bg-accent"
                      onClick={() => {
                        const muted = !state.muted;
                        call?.setMuted(muted);
                        update({ muted });
                      }}
                    >
                      {view.muted ? <icons.MicOff className="size-4" /> : <icons.Mic className="size-4" />}
                      {micLabel}
                    </button>
                  )}
                  <ui.Button variant="destructive" className="min-w-28 rounded-full" disabled={view.phase === "closing"} onClick={hangUp}>
                    <icons.PhoneOff className="size-4" />
                    {view.phase === "connecting" ? t("取消", "Cancel") : t("挂断", "Hang up")}
                  </ui.Button>
                </>
              )}
            </div>
            <audio ref={audio} autoPlay playsInline />
          </ui.DialogContent>
        </ui.Dialog>
      );
    }

    function RailButton({ width, height, className }: { width?: number; height?: number; className: string }) {
      return (
        <button
          type="button"
          title={title}
          aria-label={title}
          className={ui.cn(className, "grid shrink-0 place-items-center")}
          style={{ width: width ?? height, height: height ?? width }}
          onClick={openStandalone}
        >
          <icons.AudioLines className="size-[18px]" />
        </button>
      );
    }

    const offs = [
      g.slot("overlay", CallDialog),
      g.slot("railButton", RailButton),
      g.command({ id: "live-voice.open", title, run: openStandalone }),
      g.composerAction({
        id: "live-voice.conversation",
        title: t("语音接入当前会话", "Talk to this agent"),
        icon: <icons.AudioLines className="size-4" />,
        run: ({ sessionId }) => openConversation(sessionId),
      }),
      g.on("turn", (turn) => {
        if (turn.sessionId === state.target?.id) void conversation?.turnEnded();
      }),
      g.on("needsInput", ({ session }) => {
        if (session.id === state.target?.id) conversation?.waitingForInput();
      }),
    ];
    const shutdown = () => {
      detachConversation();
      call?.end();
      call?.dispose();
      call = undefined;
      update({ open: false, target: undefined, phase: "idle", muted: false, playbackBlocked: false, message: "" });
    };
    window.addEventListener("pagehide", shutdown);
    return () => {
      window.removeEventListener("pagehide", shutdown);
      shutdown();
      offs.forEach((off) => off());
    };
  },
});

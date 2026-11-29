/// <reference path="../gerdr.d.ts" />

import { openCall, type CallIssue } from "./call";
import { bindConversation, liveProtocol, type LiveProtocol } from "./delegation";
import { recordTranscript } from "./transcript";
import { advanceWave, AXIS_Y, createWaveMotion, LINES_PER_VOICE, wavePath, WAVE_WIDTH } from "./wave";

const RELAXED_PACE = "Speak naturally at about 90 percent of your usual conversational speed. Keep your usual short pauses and avoid stretching words.";
const VOICE_INSTRUCTIONS = "Speak naturally and concisely in the caller’s language.";
const CONVERSATION_INSTRUCTIONS = [
  VOICE_INSTRUCTIONS,
  "You are the voice interface to the caller’s existing Gerdr agent conversation.",
  "Delegate substantive requests, questions about their work, and follow-up instructions to the client. The existing agent has the conversation history and handles all tools and work.",
  "The live service acknowledges delegated requests. Avoid repeating that acknowledgment. Use silent work updates as context when the caller asks about progress. Never claim the agent started or finished work before receiving confirmation.",
  "When the coding agent is waiting for the caller, ask the caller to respond in Gerdr before the agent can continue. Repeat the question if provided, and never answer it yourself.",
  "Read back results in your own concise words. If the client says it did not catch the request, ask the caller to repeat it.",
].join(" ");
// A call to the home session (the person's assistant): the voice model talks with the caller itself and passes on
// only what concerns their work, so a call can be practice and errands at once.
const HOME_INSTRUCTIONS = [
  "You are the caller’s voice companion. Behind you, as the client, is their Gerdr assistant: an agent with their tasks, history and tools.",
  "Talk with the caller yourself: conversation, language practice, quick general questions. Answer these directly and keep the conversation flowing.",
  "Delegate to the client anything about the caller’s work or life admin: their tasks, projects, progress, schedule, things to remember, and anything they ask to be done. Never make up facts about their work.",
  "After delegating, keep talking with the caller. When the result arrives, tell them briefly in your own words at a natural pause, then return to what you were talking about.",
  "The live service acknowledges delegated requests. Avoid repeating that acknowledgment. Never claim the assistant started or finished work before receiving confirmation.",
  "When the assistant is waiting for the caller, ask the caller to respond in Gerdr before it can continue. Repeat the question if provided, and never answer it yourself.",
  "If the client says it did not catch the request, ask the caller to repeat it.",
  "Without other guidance in the briefing, speak in the caller’s language.",
].join(" ");

type Phase = "idle" | "connecting" | "connected" | "closing";

export default defineAddon({
  setup(g) {
    const { React, ui, icons } = g;
    const { useEffect, useRef, useState } = React;
    const zh = g.locale() === "zh";
    const t = (chinese: string, english: string) => (zh ? chinese : english);
    const title = t("实时语音", "Live voice");

    let state = {
      open: false,
      target: undefined as { id: string; title: string; cwd: string; home?: boolean } | undefined,
      phase: "idle" as Phase,
      muted: false,
      playbackBlocked: false,
      message: "",
    };
    let call: ReturnType<typeof openCall> | undefined;
    let audioElement: HTMLAudioElement | null = null;
    let motion = createWaveMotion();
    let conversation: ReturnType<typeof bindConversation> | undefined;
    let closeVoiceReplies: (() => void) | undefined;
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
      const [voiceChannel, voiceName] = (g.settings.get<string>("voice") ?? "auto").split(":");
      const voice = voiceChannel === "chatgpt" || voiceChannel === "openai" ? voiceName : undefined;
      const relaxed = g.settings.get<string>("pace") !== "normal";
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

      motion = createWaveMotion();
      update({ phase: "connecting", muted: false, playbackBlocked: false, message: "" });
      let rejection = "";
      let routingMessage = "";
      let protocol: LiveProtocol = "openai";
      const target = state.target;
      const brief = target?.home ? (g.settings.get<string>("brief") ?? "").trim() : "";
      const instructions = [
        target ? (target.home ? HOME_INSTRUCTIONS : CONVERSATION_INSTRUCTIONS) : VOICE_INSTRUCTIONS,
        relaxed ? RELAXED_PACE : "",
        brief ? "Briefing from the caller’s assistant (follow it):\n" + brief : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      const transcript = target?.home ? recordTranscript() : undefined;
      if (target) {
        conversation = bindConversation({
          protocol: () => protocol,
          send: (text) => g.actions.send(target.id, t("语音转写", "Voice transcript") + "\n" + text, { markSource: true }),
          reply: () => g.sessions.reply(target.id),
          speak: (event) => call?.speak(event) ?? false,
          missingTranscript: t("没收到这次请求的转写，请让用户再说一次。", "No transcript arrived for that request. Ask the caller to repeat it."),
          sendFailed: t("无法确认指令已送达原会话。", "Delivery of the request to the Gerdr conversation could not be confirmed."),
          replyUnavailable: t("未收到可播报的回复，请查看原会话。", "No reply is available to read aloud. Check the Gerdr conversation."),
          needsInput: t(
            "Agent 正等你在 Gerdr 的原会话回答，收到回答才能继续。",
            "The coding agent is waiting for your answer in Gerdr before it can continue.",
          ),
        });
        const binding = conversation;
        closeVoiceReplies = g.sessions.voiceReplies?.(target.id, (reply) => {
          switch (reply.kind) {
            case "progress":
              if (reply.text) binding.progress(reply.text);
              break;
            case "waiting":
              binding.waitingForInput(reply.text);
              break;
            case "done":
              binding.turnEnded();
              break;
            default:
              if (reply.text) binding.report({ text: reply.text, final: reply.final });
          }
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
                  instructions,
                  ...(voice && { audio: { output: { voice } } }),
                  ...(target && { delegation: { type: "client", acknowledgement_delay_ms: 500 } }),
                },
                transport: { type: "webrtc", sdp },
              },
            });
            if (response.status !== 201) {
              rejection = explainStatus(response.status);
              throw new Error("SubHub rejected the call");
            }
            const { session, transport } = response.json<{ session?: { id?: string }; transport?: { type?: string; sdp?: string } }>();
            protocol = liveProtocol(response.headers["x-subhub-live-protocol"], session?.id);
            if (voice && voiceChannel !== protocol) {
              const channel = protocol === "chatgpt" ? "ChatGPT" : "OpenAI API";
              routingMessage = t(
                `本次通话走 ${channel} 通道。请在语音设置里选对应通道的音色，下次拨号生效。`,
                `This call uses the ${channel} channel. Choose a voice for that channel in Voice settings for your next call.`,
              );
            }
            if (transport?.type !== "webrtc" || typeof transport.sdp !== "string" || !transport.sdp.trim()) {
              throw new Error("Invalid WebRTC answer");
            }
            return transport.sdp;
          },
          ready: () => update({ phase: "connected", message: routingMessage }),
          event(event) {
            transcript?.receive(event as any);
            conversation?.receive(event);
          },
          playbackBlocked: (blocked) => update({ playbackBlocked: blocked }),
          warning: (issue) => update({ message: issues[issue] }),
          ended(issue) {
            if (target && transcript) deliverTranscript(target.id, transcript);
            detachConversation();
            call = undefined;
            const message = issue ? rejection || issues[issue] : "";
            if (message && !state.open) void g.notify(message, { level: "error" });
            update({
              phase: "idle",
              open: !!issue && state.open,
              muted: false,
              playbackBlocked: false,
              message,
            });
          },
        });
      } catch {
        detachConversation();
        update({ phase: "idle", message: unsupported });
      }
    }

    /** After a call to the home session: what was said goes to the assistant, which decides what to do with it. */
    function deliverTranscript(sessionId: string, transcript: ReturnType<typeof recordTranscript>) {
      const text = transcript.message({
        header: t("[语音通话记录] 刚挂断的一通电话，约 {minutes} 分钟。", "[Call transcript] A call that just ended, about {minutes} min."),
        note: t(
          "挂断后自动发来。标了「已转给你」的话通话中已经交给你处理过，不用再做一遍。",
          "Sent automatically after hanging up. Lines marked “passed on” already reached you during the call; don’t act on them twice.",
        ),
        caller: t("我", "Me"),
        ai: "AI",
        delegated: t("（已转给你）", " (passed on)"),
      });
      if (text) {
        g.actions.send(sessionId, text, { markSource: true }).catch(() =>
          g.notify(t("通话记录没能发给默认会话。", "Couldn’t send the call transcript to the home session."), { level: "error" }),
        );
      } else if (transcript.empty() && transcript.seconds() > 30) {
        console.info("[live-voice] no transcript; event types:", transcript.types());
        g.notify(t("这通电话没拿到转写，没有发通话记录。", "No transcript came with this call, so none was sent."));
      }
    }

    function detachConversation() {
      closeVoiceReplies?.();
      closeVoiceReplies = undefined;
      conversation?.dispose();
      conversation = undefined;
    }

    function openConversation(sessionId: string) {
      if (state.phase !== "idle") {
        setOpen(true);
        return;
      }
      const target = g.state().sessions.find((session) => session.id === sessionId);
      if (!target) return;
      update({ open: true, target, message: "" });
      dial();
    }

    function openStandalone() {
      if (state.phase !== "idle") {
        setOpen(true);
        return;
      }
      const home = (g.settings.get<string>("homeSession") ?? "").trim();
      const known = home ? g.state().sessions.find((session) => session.id === home) : undefined;
      const target = home ? { id: home, title: known?.title || t("默认会话", "Home session"), cwd: known?.cwd ?? "", home: true } : undefined;
      update({ open: true, target, message: "" });
      dial();
    }

    function dial() {
      if (audioElement) start(audioElement);
    }

    function bindAudio(element: HTMLAudioElement | null) {
      audioElement = element;
      if (element && state.open && state.phase === "idle" && !state.message) dial();
    }

    function hangUp() {
      if (!call || state.phase === "closing") return;
      detachConversation();
      update({ phase: "closing", open: false, playbackBlocked: false, message: "" });
      call.end();
    }

    function setOpen(open: boolean) {
      update({ open });
    }

    function openSettings() {
      setOpen(false);
      if (g.settings.open) g.settings.open();
      else void g.actions.runCommand("settings");
    }

    function Wave({ connected, compact = false }: { connected: boolean; compact?: boolean }) {
      const svg = useRef<SVGSVGElement | null>(null);
      useEffect(() => {
        if (!svg.current || !connected) return;
        const paths = svg.current.querySelectorAll("path");
        const reduced = matchMedia("(prefers-reduced-motion: reduce)");
        let frame = 0;
        function draw(now: number) {
          const levels = call?.levels();
          advanceWave(motion, levels?.local ?? 0, levels?.remote ?? 0, now, reduced.matches);
          paths.forEach((path) => {
            path.setAttribute("d", wavePath(Number(path.dataset.line), motion));
          });
          frame = requestAnimationFrame(draw);
        }
        frame = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(frame);
      }, [connected]);

      return (
        <svg ref={svg} viewBox={`0 0 ${WAVE_WIDTH} ${AXIS_Y * 2}`} className="block w-full overflow-visible" aria-hidden="true">
          {!compact && <line x1="0" x2={WAVE_WIDTH} y1={AXIS_Y} y2={AXIS_Y} className="stroke-border/70" strokeDasharray="2 5" />}
          {["stroke-brand", "stroke-ok"].map((color, voice) => (
            <g key={color} data-voice={voice === 0 ? "local" : "remote"} className={color} fill="none" strokeLinecap="round">
              {Array.from({ length: compact ? 2 : LINES_PER_VOICE }, (_, layer) => {
                const line = voice * LINES_PER_VOICE + layer;
                return (
                  <path
                    key={layer}
                    data-line={line}
                    d={wavePath(line, connected ? motion : undefined)}
                    strokeOpacity={1 - layer * (compact ? 0.35 : 0.17)}
                    strokeWidth={compact ? 12 - layer * 4 : layer === 0 ? 2 : 1.25}
                  />
                );
              })}
            </g>
          ))}
        </svg>
      );
    }

    function CallDialog() {
      const view = useView();
      const connected = view.phase === "connected";
      const active = view.phase !== "idle";
      const restoreLabel = t("恢复实时语音通话", "Restore live voice call");
      const minimizeLabel = t("最小化通话", "Minimize call");
      const status = {
        idle: t("准备就绪", "Ready to call"),
        connecting: t("正在连接", "Connecting"),
        connected: t("通话中", "In call"),
        closing: t("正在挂断", "Ending call"),
      }[view.phase];
      const micLabel = view.muted ? t("取消静音", "Unmute") : t("静音", "Mute");

      return (
        <>
          {/* Keep the audio element mounted when the dialog is minimized or Settings is opened. */}
          <audio ref={bindAudio} autoPlay playsInline />
          {!view.open && (view.phase === "connecting" || connected) && (
            <button
              type="button"
              className="fixed right-3 top-[calc(env(safe-area-inset-top)+6.5rem)] z-[45] grid size-11 place-items-center rounded-full border bg-background/95 px-1.5 shadow-lg md:right-4 md:top-14"
              aria-label={restoreLabel}
              title={restoreLabel}
              onClick={() => setOpen(true)}
            >
              <Wave connected={connected} compact />
            </button>
          )}
          <ui.Dialog open={view.open} onOpenChange={setOpen}>
            <ui.DialogContent showCloseButton={!active} className="gap-4 overflow-y-auto sm:max-w-md max-h-[calc(100dvh-2rem)]">
              {active && (
                <button
                  type="button"
                  className="absolute right-3 top-3 grid size-9 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                  aria-label={minimizeLabel}
                  title={minimizeLabel}
                  onClick={() => setOpen(false)}
                >
                  <icons.Minus className="size-4" />
                </button>
              )}
              <ui.DialogHeader className="items-center gap-1 px-5 text-center sm:text-center">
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

              <div className="rounded-2xl border border-border/70 bg-linear-to-b from-muted/40 to-background px-4 pb-3 pt-1 sm:px-5">
                <Wave connected={connected && view.open} />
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
                  <ui.Button className="min-w-32 rounded-full" onClick={dial}>
                    <icons.Phone className="size-4" />
                    {view.message ? t("重试", "Retry") : t("开始通话", "Start call")}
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
              <button
                type="button"
                className="mx-auto inline-flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
                onClick={openSettings}
              >
                {t("语音设置", "Voice settings")}
                <icons.ArrowUpRight className="size-3" />
              </button>
            </ui.DialogContent>
          </ui.Dialog>
        </>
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
        if (!g.sessions.voiceReplies && session.id === state.target?.id) conversation?.waitingForInput();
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

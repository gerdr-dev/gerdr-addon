/// <reference path="../gerdr.d.ts" />

import { openCall, type CallIssue } from "./call";
import { bindConversation, liveProtocol, voiceFrames, type LiveProtocol } from "./delegation";
import { recordEvents } from "./diagnostics";
import { recordTranscript, type Turn } from "./transcript";
import { advanceWave, AXIS_Y, createWaveMotion, LINES_PER_VOICE, wavePath, WAVE_WIDTH } from "./wave";

const RELAXED_PACE = "Speak naturally at about 90 percent of your usual conversational speed. Keep your usual short pauses and avoid stretching words.";
const HANG_UP = "When the caller asks you to hang up or end the call, say one short goodbye; the call then ends by itself.";
const VOICE_INSTRUCTIONS = "Speak naturally and concisely in the caller’s language. " + HANG_UP;
// A call to any agent conversation: the voice model talks with the caller itself (conversation, practice, quick
// questions) and passes on what concerns the work, so a call can be practice and errands at once. One way for every
// conversation (the person, 2026-11-29: 「所有的 agent 难道有不同的对待方式吗？」): which agent it is, and what it
// does with the call afterwards, is the agent's own business (the add-on's voice-calls skill tells it how).
const AGENT_INSTRUCTIONS = [
  "You are the caller’s voice companion. Behind you, as the client, is a Gerdr agent conversation: the agent has its history, the caller’s tasks and tools.",
  "Talk with the caller yourself: conversation, language practice, quick general questions. Answer these directly and keep the conversation flowing.",
  "Delegate to the client anything about the caller’s work or that conversation: tasks, projects, code, progress, things to remember, and anything they ask to be done. Never make up facts about their work.",
  "After delegating, keep talking with the caller. Use silent work updates as context when the caller asks about progress. When the result arrives, tell them briefly in your own words at a natural pause, then return to what you were talking about.",
  "The live service acknowledges delegated requests. Avoid repeating that acknowledgment. Never claim the agent started or finished work before receiving confirmation.",
  "When the agent is waiting for the caller, ask the caller to respond in Gerdr before it can continue. Repeat the question if provided, and never answer it yourself.",
  "If the client says it did not catch the request, ask the caller to repeat it.",
  "Without other guidance in your long-term memory, speak in the caller’s language.",
  HANG_UP,
].join(" ");

/** How much of the conversation goes with a call by default (the contextChars setting), in characters. */
const RECENT_CHARS = 2000;
/** Messages read back to find that much: a long agent reply fills it alone, short ones need more. */
const RECENT_MESSAGES = 30;

// The caller asking to end the call, in English or Chinese. Not plain "bye" / 再见: they come up in practice too.
const HANG_UP_WORDS = /\b(hang (it )?up|end (the|this) call)\b|挂(了|断|掉|电话)|结束通话/i;

// Caller turns (not passed on) that make a call worth reviewing right after hanging up.
const REVIEW_MIN_TURNS = 6;
/** Live captions: how often a line still being said goes up to the conversation (ms). */
const PARTIAL_MS = 300;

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
      target: undefined as { id: string; title: string; cwd: string } | undefined,
      phase: "idle" as Phase,
      connectedAt: 0,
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
      signaling: t("无法建立通话。请检查 API 地址和网络。", "Couldn’t start the call. Check the API URL and network."),
      disconnected: t("语音连接已断开，可以重新拨打。", "The voice connection was lost. You can call again."),
      server: t("语音服务暂时遇到问题。", "The voice service encountered an error."),
      unconfirmed: t("已断开连接，语音服务未确认通话结束。", "Disconnected before the voice service confirmed the call ended."),
    };

    function explainStatus(status: number) {
      if (status === 401 || status === 403) {
        return t("请检查 API Key，以及它能不能用这个模型。", "Check your API Key and whether it can use the model.");
      }
      if (status === 404) {
        return t("这个 API 地址没有实时语音接口。", "This API URL has no live voice endpoint.");
      }
      return t(
        `建立通话失败（HTTP ${status}）。请检查通话模型和 API 地址。`,
        `The call couldn’t start (HTTP ${status}). Check the Live model and the API URL.`,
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
          message: t("先在设置 → 扩展 → 实时语音中填写 API 地址和 API Key。", "Set the API URL and API Key in Settings → Add-ons → Live voice."),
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
        update({ message: t("请在实时语音设置中填写有效的 HTTPS API 地址。", "Enter a valid HTTPS API URL in Live voice settings.") });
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
      // About the caller, so it goes with every call, standalone ones too. Kept per project ("scope": "project"): the
      // project of the conversation called (forSession), else the project on screen
      let brief = (g.settings.get<string>("brief") ?? "").trim();
      // Where the conversation left off (its agent's last reply): the voice model can't look it up, so a call that
      // picks up a typed chat starts knowing what it was about. Read as the call is set up, no extra agent turn
      const instructions = (recent: string, brief: string) =>
        [
          target ? AGENT_INSTRUCTIONS : VOICE_INSTRUCTIONS,
          relaxed ? RELAXED_PACE : "",
          brief ? "Your long-term memory of the caller, kept across calls (true and current; follow it):\n" + brief : "",
          recent ? "Where this conversation left off (its latest messages). Background only: don’t bring it up or summarize it; use it if the caller picks that topic up:\n" + recent : "",
        ]
          .filter(Boolean)
          .join("\n\n");
      // Gerdr that draws call turns as bubbles (voiceTurn): each turn shows in the conversation as it ends and rides
      // along with the next message the agent gets; without it the whole call goes in one message after hanging up.
      const voiceTurn = (g.sessions as any).voiceTurn as
        | ((
            sessionId: string,
            turn: { role: "user" | "assistant"; text: string; turn: string; call?: string; partial?: boolean },
          ) => Promise<{ partial?: boolean } | void>)
        | undefined;
      const live = target && voiceTurn
        ? {
            sessionId: target.id,
            call: `call_${Date.now().toString(36)}`,
            post: voiceTurn,
            failed: false,
            // Lines go up one at a time, in order: a partial overtaking another (or the finished line) would show
            // older words, or be the one that holds the line's place
            queue: Promise.resolve(),
            // Until the backend says it doesn't take partial lines (an older Gerdr logs each as a finished line)
            partials: true,
          }
        : undefined;
      const send = (turn: Turn, partial: boolean) => {
        if (!live) return;
        const body = { role: turn.who === "caller" ? ("user" as const) : ("assistant" as const), text: turn.text, turn: turn.id, call: live.call, ...(partial && { partial }) };
        live.queue = live.queue.then(() =>
          live.post(live.sessionId, body).then(
            (answer) => {
              if (partial && !answer?.partial) live.partials = false;
            },
            () => {
              // A turn that didn't go up (an older Gerdr backend behind a newer page answers 404): the whole call is
              // sent after hanging up instead, as before, so nothing is lost. A lost partial is only a caption.
              if (!partial) live.failed = true;
            },
          ),
        );
      };
      // Live captions: a line being said goes up as it grows, at most every PARTIAL_MS (the latest text when the
      // timer fires), then once more finished at turn.done. The turn the words came in on shows them as they come,
      // like a call page's subtitles, instead of the whole sentence appearing after it's over.
      const growing = new Map<string, { turn: Turn; timer?: ReturnType<typeof setTimeout>; at: number }>();
      const postPartial = (turn: Turn) => {
        if (!live || !live.partials) return;
        let line = growing.get(turn.id);
        if (!line) growing.set(turn.id, (line = { turn, at: 0 }));
        line.turn = turn;
        if (line.timer) return;
        const it = line;
        it.timer = setTimeout(() => {
          it.timer = undefined;
          it.at = Date.now();
          if (live.partials) send(it.turn, true);
        }, Math.max(0, it.at + PARTIAL_MS - Date.now()));
      };
      const postTurn = (turn: Turn) => {
        const line = growing.get(turn.id);
        clearTimeout(line?.timer);
        growing.delete(turn.id);
        send(turn, false);
      };
      const transcript = target ? recordTranscript({ onTurn: live ? postTurn : undefined, onPartial: live ? postPartial : undefined }) : undefined;
      // The ChatGPT channel takes the session's instructions but its voice model doesn't follow them (asked the
      // caller's name with the name in the long-term memory: "I don't know your name yet", 2026-11-29). Context appended on
      // the data channel once the call is up is what it reads, so the long-term memory and recent reply go there as well.
      let context = "";
      // "Hang up" said on the call: the voice model has no way to end it, so the add-on does, once its goodbye is
      // said (the next assistant turn ends) or after a few seconds without one. ChatGPT channel turns only.
      let hangUpTimer: ReturnType<typeof setTimeout> | undefined;
      let hangUpAsked = false;
      // In the Android App: keeps the call going with the phone locked and shows a "call in progress" notification
      // whose hang-up button hangs up here. Begun once connected, while the caller is still in the App (Android 14+
      // only starts it then); optional so the add-on still loads on a Gerdr without g.call.
      let endInApp: (() => void) | undefined;
      function watchHangUp(event: any) {
        if (event?.type !== "turn.done" || typeof event.turn?.transcript !== "string") return;
        if (event.turn.role === "user" && HANG_UP_WORDS.test(event.turn.transcript)) {
          hangUpAsked = true;
          clearTimeout(hangUpTimer);
          hangUpTimer = setTimeout(hangUp, 8_000);
        } else if (event.turn.role === "assistant" && hangUpAsked) {
          clearTimeout(hangUpTimer);
          // turn.done comes when the reply is generated; give its audio time to play
          hangUpTimer = setTimeout(hangUp, 2_500);
        }
      }
      const diagnostics = recordEvents();
      if (target) {
        conversation = bindConversation({
          protocol: () => protocol,
          send: (text) =>
            g.actions.send(target.id, t("语音转写", "Voice transcript") + "\n" + text, {
              markSource: true,
              // the bubble above already shows what was said: fold the request to one line, and show it right under
              // that bubble even while the agent works (inPlace), not at the bottom until the agent reads it
              ...(live && { fold: t("转给你：", "Passed on: ") + [...text].slice(0, 40).join(""), inPlace: true }),
            } as any),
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
            const recent = target ? await recentConversation(target.id) : "";
            const forSession = (g.settings as any).forSession as ((id: string) => Promise<Record<string, unknown>>) | undefined;
            if (target && forSession) brief = String((await forSession(target.id).catch(() => ({}) as Record<string, unknown>)).brief ?? brief).trim();
            context = instructions(recent, brief);
            const response = await g.fetch(endpoint, {
              method: "POST",
              headers: { Authorization: `Bearer ${key}` },
              body: {
                session: {
                  model,
                  instructions: instructions(recent, brief),
                  ...(voice && { audio: { output: { voice } } }),
                  ...(target && { delegation: { type: "client", acknowledgement_delay_ms: 500 } }),
                },
                transport: { type: "webrtc", sdp },
              },
            });
            if (response.status !== 201) {
              rejection = explainStatus(response.status);
              throw new Error("The API rejected the call");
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
          ready() {
            update({ phase: "connected", connectedAt: Date.now(), message: routingMessage });
            endInApp ??= g.call?.begin({ title: t("Gerdr 通话中", "Gerdr call in progress"), onHangUp: hangUp });
            if (protocol !== "chatgpt" || !context) return;
            // Appended context is something the ChatGPT channel's model answers: with it, the model started talking ~0.4 s
            // after connecting, before the caller said a word, often about the last reply (2026-11-29, 7 of 9 calls; none
            // of the calls before it). Framed as background, and told to wait for the caller, at both ends
            const quiet = "[Background for this call, not a message from the caller. Don’t reply to it or speak yet: wait silently until the caller speaks first, then answer only what they say.]";
            for (const text of voiceFrames(`${quiet}\n\n${context}\n\n${quiet}`)) {
              call?.speak({ type: "session.context.append", channel: "commentary", content: [{ type: "input_text", text }] });
            }
          },
          event(event) {
            diagnostics.receive(event);
            watchHangUp(event);
            transcript?.receive(event as any);
            conversation?.receive(event);
          },
          playbackBlocked: (blocked) => update({ playbackBlocked: blocked }),
          warning: (issue) => update({ message: issues[issue] }),
          ended(issue) {
            clearTimeout(hangUpTimer);
            endInApp?.();
            endInApp = undefined;
            const summary = diagnostics.summary(protocol);
            if (Object.keys(summary.types).length) {
              void g.events
                .emit({ kind: "call.events", title: `${summary.protocol} call, ${summary.seconds}s`, data: summary })
                .catch(() => {});
            }
            if (target && transcript) {
              if (live && !live.failed) endLiveCall(live, transcript, postTurn);
              else deliverTranscript(target.id, transcript);
            }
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

    /**
     * After a call shown live: the turns cut off by hanging up go up too, then one short folded message lets the agent
     * act on the call (the bubbles ride along with it), only when the caller said something it hasn't acted on.
     */
    function endLiveCall(live: { sessionId: string }, transcript: ReturnType<typeof recordTranscript>, postTurn: (turn: Turn) => void) {
      transcript.unfinished().forEach(postTurn);
      // A short call (a question, "remember my name") isn't worth a turn of its own: its bubbles ride along with the
      // next message anyway. A real practice session is: the agent notes mistakes and updates the long-term memory.
      if (transcript.callerTurns() < REVIEW_MIN_TURNS) return;
      const text = t(
        "[通话结束] 刚挂断。上面是这通电话里说的话；转给过你的已经处理过，不用再做一遍。",
        "[Call ended] The call above just ended. Requests already passed on to you were handled; don't act on them twice.",
      );
      // A moment for the last turns to land before the message they ride on
      setTimeout(() => {
        g.actions.send(live.sessionId, text, { markSource: true, fold: t("通话结束", "Call ended") } as any).catch(() =>
          g.notify(t("没能通知会话通话结束了。", "Couldn’t tell the conversation the call ended."), { level: "error" }),
        );
      }, 800);
    }

    /** After a call: what was said goes to the conversation, whose agent decides what to do with it. */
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
          g.notify(t("通话记录没能发进会话。", "Couldn’t send the call transcript to the conversation."), { level: "error" }),
        );
      } else if (transcript.empty() && transcript.seconds() > 30) {
        console.info("[live-voice] no transcript; event types:", transcript.types());
        g.notify(t("这通电话没拿到转写，没有发通话记录。", "No transcript came with this call, so none was sent."));
      }
    }

    /**
     * The end of the conversation, both sides, up to the contextChars setting (0: none): where it left off, for a call
     * that picks up a typed chat. A Gerdr without g.sessions.read gives only the agent's last reply.
     */
    async function recentConversation(sessionId: string) {
      const raw = Number(g.settings.get<number>("contextChars") ?? RECENT_CHARS);
      const max = Number.isFinite(raw) ? Math.max(0, raw) : RECENT_CHARS;
      if (!max) return "";
      const cut = (text: string) => (text.length > max ? "…" + text.slice(-max) : text);
      try {
        const read = (g.sessions as any).read as ((id: string, o?: { last?: number }) => Promise<{ role: string; text: string }[]>) | undefined;
        if (!read) {
          const r = await g.sessions.reply(sessionId);
          return cut((r.text || r.final || "").trim());
        }
        const lines: string[] = [];
        let left = max;
        for (const m of (await read(sessionId, { last: RECENT_MESSAGES })).reverse()) {
          const text = m.text.replace(/\s+/g, " ").trim();
          if (!text) continue;
          const line = `${m.role === "user" ? "Caller" : "Agent"}: ${text}`;
          if (line.length > left) {
            if (!lines.length) lines.push(cut(line));
            break;
          }
          lines.push(line);
          left -= line.length + 1;
        }
        return lines.reverse().join("\n");
      } catch {
        return "";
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
      const target = home ? { id: home, title: known?.title || t("默认会话", "Home session"), cwd: known?.cwd ?? "" } : undefined;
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

    // /call: a call to this conversation's agent, or hang up the one going on (whichever conversation it is with)
    function toggleCall(sessionId: string) {
      if (state.phase === "idle") return openConversation(sessionId);
      if (state.phase !== "closing") hangUp();
    }

    function setOpen(open: boolean) {
      update({ open });
    }

    function openSettings() {
      setOpen(false);
      if (g.settings.open) g.settings.open();
      else void g.actions.runCommand("settings");
    }

    let waveIds = 0;
    function Wave({ connected, compact = false }: { connected: boolean; compact?: boolean }) {
      const svg = useRef<SVGSVGElement | null>(null);
      const uid = useRef(`live-voice-${++waveIds}`).current;
      useEffect(() => {
        if (!svg.current || !connected) return;
        const paths = svg.current.querySelectorAll("path");
        // The call screen's glow follows the same envelopes as the lines
        const stage = compact ? null : svg.current.closest<HTMLElement>("[data-live-stage]");
        const reduced = matchMedia("(prefers-reduced-motion: reduce)");
        let frame = 0;
        function draw(now: number) {
          const levels = call?.levels();
          advanceWave(motion, levels?.local ?? 0, levels?.remote ?? 0, now, reduced.matches);
          paths.forEach((path) => {
            path.setAttribute("d", wavePath(Number(path.dataset.line), motion));
          });
          stage?.style.setProperty("--lv-l", motion.local.level.toFixed(3));
          stage?.style.setProperty("--lv-r", motion.remote.level.toFixed(3));
          frame = requestAnimationFrame(draw);
        }
        frame = requestAnimationFrame(draw);
        return () => {
          cancelAnimationFrame(frame);
          stage?.style.setProperty("--lv-l", "0");
          stage?.style.setProperty("--lv-r", "0");
        };
      }, [connected]);

      const voices = [
        { key: "local", text: "text-brand" },
        { key: "remote", text: "text-ok" },
      ];
      return (
        <svg ref={svg} viewBox={`0 0 ${WAVE_WIDTH} ${AXIS_Y * 2}`} className="block w-full overflow-visible" aria-hidden="true">
          {!compact && (
            <defs>
              {voices.map(({ key, text }) => (
                <linearGradient key={key} id={`${uid}-${key}`} className={text} gradientUnits="userSpaceOnUse" x1="0" x2={WAVE_WIDTH} y1="0" y2="0">
                  <stop offset="0" stopColor="currentColor" stopOpacity="0" />
                  <stop offset="0.22" stopColor="currentColor" />
                  <stop offset="0.78" stopColor="currentColor" />
                  <stop offset="1" stopColor="currentColor" stopOpacity="0" />
                </linearGradient>
              ))}
            </defs>
          )}
          {voices.map(({ key, text }, voice) => (
            <g key={key} data-voice={key} className={text} fill="none" strokeLinecap="round" stroke={compact ? "currentColor" : `url(#${uid}-${key})`}>
              {Array.from({ length: compact ? 2 : LINES_PER_VOICE }, (_, layer) => {
                const line = voice * LINES_PER_VOICE + layer;
                return (
                  <path
                    key={layer}
                    data-line={line}
                    d={wavePath(line, connected ? motion : undefined)}
                    strokeOpacity={1 - layer * (compact ? 0.35 : 0.2)}
                    strokeWidth={compact ? 12 - layer * 4 : layer === 0 ? 2.5 : 1.25}
                    style={!compact && layer === 0 ? { filter: "drop-shadow(0 0 5px currentColor)" } : undefined}
                  />
                );
              })}
            </g>
          ))}
        </svg>
      );
    }

    function Elapsed({ since }: { since: number }) {
      const [now, setNow] = useState(Date.now());
      useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
      }, []);
      const seconds = Math.max(0, Math.floor((now - since) / 1000));
      const h = Math.floor(seconds / 3600);
      const mm = String(Math.floor((seconds % 3600) / 60)).padStart(h ? 2 : 1, "0");
      const ss = String(seconds % 60).padStart(2, "0");
      return <span className="tabular-nums">{h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`}</span>;
    }

    function RoundButton({
      icon: Icon,
      label,
      tone,
      pressed,
      disabled,
      onClick,
    }: {
      icon: any;
      label: string;
      tone?: "ok" | "bad";
      pressed?: boolean;
      disabled?: boolean;
      onClick(): void;
    }) {
      return (
        <button
          type="button"
          aria-pressed={pressed}
          disabled={disabled}
          onClick={onClick}
          className="group flex w-20 flex-col items-center gap-2 text-xs font-medium text-muted-foreground outline-none disabled:opacity-50"
        >
          <span
            className={ui.cn(
              "grid size-16 place-items-center rounded-full transition duration-200 group-active:scale-95 group-focus-visible:ring-2 group-focus-visible:ring-ring",
              tone === "bad" && "bg-bad text-white shadow-lg shadow-bad/30 group-hover:brightness-110",
              tone === "ok" && "bg-ok text-white shadow-lg shadow-ok/30 group-hover:brightness-110",
              !tone && (pressed ? "bg-foreground text-background" : "bg-foreground/[0.07] text-foreground ring-1 ring-border/70 backdrop-blur group-hover:bg-foreground/[0.12]"),
            )}
          >
            <Icon className="size-6" />
          </span>
          {label}
        </button>
      );
    }

    function CallDialog() {
      const view = useView();
      const connected = view.phase === "connected";
      const active = view.phase !== "idle";
      const restoreLabel = t("恢复实时语音通话", "Restore live voice call");
      const minimizeLabel = t("最小化通话", "Minimize call");
      const settingsLabel = t("语音设置", "Voice settings");
      const status = {
        idle: view.message ? t("通话未接通", "Not connected") : t("准备就绪", "Ready to call"),
        connecting: t("正在连接…", "Connecting…"),
        connected: t("通话中", "In call"),
        closing: t("正在挂断…", "Ending call…"),
      }[view.phase];
      const callee = view.target?.title || title;
      const subtitle = view.target && view.target.cwd ? view.target.cwd.split("/").filter(Boolean).at(-1) : "";

      return (
        <>
          {/* Keep the audio element mounted when the dialog is minimized or Settings is opened. */}
          <audio ref={bindAudio} autoPlay playsInline />
          {!view.open && (view.phase === "connecting" || connected) && (
            // A dark call pill, the same in light and dark themes: the two voices and how long the call has run
            <button
              type="button"
              className="fixed right-3 top-[calc(env(safe-area-inset-top)+6.5rem)] z-[45] flex h-10 items-center gap-2 rounded-full bg-zinc-900/90 px-3.5 text-white shadow-lg shadow-black/40 backdrop-blur-md transition active:scale-95 md:right-4 md:top-14"
              aria-label={restoreLabel}
              title={restoreLabel}
              onClick={() => setOpen(true)}
            >
              <span className="w-12 shrink-0">
                <Wave connected={connected} compact />
              </span>
              <span className="text-xs font-medium leading-none tabular-nums text-white/90">
                {connected && view.connectedAt > 0 ? <Elapsed since={view.connectedAt} /> : t("连接中", "Calling")}
              </span>
            </button>
          )}
          <ui.Dialog open={view.open} onOpenChange={setOpen}>
            <ui.DialogContent
              showCloseButton={!active}
              className="gap-0 overflow-hidden overflow-y-auto rounded-3xl border-border/60 p-0 shadow-2xl sm:max-w-sm max-h-[calc(100dvh-2rem)]"
            >
              <div data-live-stage className="relative isolate flex flex-col items-center px-6 pb-7 pt-5" style={{ "--lv-l": 0, "--lv-r": 0 } as any}>
                {/* Ambient light: blue follows you, green follows the AI */}
                <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 bg-linear-to-b from-foreground/[0.04] via-transparent to-transparent" />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute left-[32%] top-[44%] -z-10 size-52 rounded-full bg-brand blur-3xl"
                  style={{ opacity: "calc(0.07 + var(--lv-l) * 0.3)", transform: "translate(-50%, -50%) scale(calc(0.85 + var(--lv-l) * 0.4))" }}
                />
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute left-[68%] top-[44%] -z-10 size-52 rounded-full bg-ok blur-3xl"
                  style={{ opacity: "calc(0.07 + var(--lv-r) * 0.3)", transform: "translate(-50%, -50%) scale(calc(0.85 + var(--lv-r) * 0.4))" }}
                />

                <div className="flex w-full items-center justify-between">
                  <button
                    type="button"
                    className="grid size-9 place-items-center rounded-full text-muted-foreground transition hover:bg-foreground/10 hover:text-foreground"
                    aria-label={settingsLabel}
                    title={settingsLabel}
                    onClick={openSettings}
                  >
                    <icons.Settings2 className="size-4" />
                  </button>
                  {active && (
                    <button
                      type="button"
                      className="grid size-9 place-items-center rounded-full text-muted-foreground transition hover:bg-foreground/10 hover:text-foreground"
                      aria-label={minimizeLabel}
                      title={minimizeLabel}
                      onClick={() => setOpen(false)}
                    >
                      <icons.ChevronDown className="size-5" />
                    </button>
                  )}
                </div>

                <div className="relative mt-2 grid size-20 place-items-center">
                  {view.phase === "connecting" && <span aria-hidden="true" className="absolute inset-0 rounded-full bg-ok/25 animate-ping" />}
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 rounded-full ring-2 ring-ok/50"
                    style={{ opacity: "calc(var(--lv-r) * 1.4)", transform: "scale(calc(1 + var(--lv-r) * 0.35))" }}
                  />
                  <span className="relative grid size-20 place-items-center rounded-full bg-linear-to-br from-brand/30 via-foreground/[0.06] to-ok/30 text-foreground ring-1 ring-border/70 shadow-inner">
                    <icons.AudioLines className="size-8 opacity-85" />
                  </span>
                </div>

                <ui.DialogHeader className="mt-4 w-full items-center gap-1 text-center sm:text-center">
                  <ui.DialogTitle className="max-w-full truncate text-xl font-semibold tracking-tight">{callee}</ui.DialogTitle>
                  <ui.DialogDescription className="flex items-center justify-center gap-1.5 text-sm">
                    <span className={ui.cn("size-1.5 rounded-full", connected ? "bg-ok" : view.phase === "idle" ? "bg-muted-foreground" : "bg-warn animate-pulse")} />
                    <span role="status">{status}</span>
                    {connected && view.connectedAt > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <Elapsed since={view.connectedAt} />
                      </>
                    )}
                  </ui.DialogDescription>
                  {subtitle && <p className="max-w-full truncate text-xs text-muted-foreground/80" title={view.target?.cwd}>{subtitle}</p>}
                </ui.DialogHeader>

                <div className="mt-5 w-full">
                  <Wave connected={connected && view.open} />
                  <div className="mt-1 flex justify-center gap-5 text-[11px] font-medium text-muted-foreground">
                    <span className="flex items-center gap-1.5">
                      <span className={ui.cn("size-1.5 rounded-full", view.muted ? "bg-muted-foreground" : "bg-brand")} />
                      {view.muted ? t("你 · 已静音", "You · muted") : t("你", "You")}
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="size-1.5 rounded-full bg-ok" />
                      AI
                    </span>
                  </div>
                </div>

                {view.message && (
                  <p role="alert" className="mt-4 rounded-xl bg-bad/10 px-3 py-2 text-center text-xs leading-relaxed text-bad">
                    {view.message}
                  </p>
                )}
                {view.playbackBlocked && (
                  <button type="button" className="mt-3 rounded-full bg-brand/10 px-3 py-1.5 text-xs font-medium text-brand hover:bg-brand/15" onClick={() => void call?.play()}>
                    {t("点这里播放通话声音", "Tap to play call audio")}
                  </button>
                )}

                <div className="mt-7 flex items-start justify-center gap-8">
                  {view.phase === "idle" ? (
                    <RoundButton icon={icons.Phone} tone="ok" label={view.message ? t("重试", "Retry") : t("开始通话", "Start call")} onClick={dial} />
                  ) : (
                    <>
                      {connected && (
                        <RoundButton
                          icon={view.muted ? icons.MicOff : icons.Mic}
                          pressed={view.muted}
                          label={view.muted ? t("取消静音", "Unmute") : t("静音", "Mute")}
                          onClick={() => {
                            const muted = !state.muted;
                            call?.setMuted(muted);
                            update({ muted });
                          }}
                        />
                      )}
                      <RoundButton
                        icon={icons.PhoneOff}
                        tone="bad"
                        disabled={view.phase === "closing"}
                        label={view.phase === "connecting" ? t("取消", "Cancel") : t("挂断", "Hang up")}
                        onClick={hangUp}
                      />
                    </>
                  )}
                </div>
              </div>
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

    // The form without homeSession: which conversation the sidebar call goes to is a panel's to keep (Superagent's
    // chats), not something to pick by pasting a session id. Still declared in addon.json, for `gerdr addon config`
    function Settings({ Field, values }: { Field: any; values: Record<string, unknown> }) {
      const home = String(values.homeSession ?? "").trim();
      const known = home ? g.state().sessions.find((s) => s.id === home) : undefined;
      return (
        <div className="space-y-2.5">
          <Field name="baseUrl" />
          <Field name="apiKey" />
          <Field name="model" />
          <Field name="voice" />
          <Field name="pace" />
          <Field name="brief" />
          <Field name="contextChars" />
          <Field name="showInComposer" />
          <div className="text-[11px] text-muted-foreground">
            {home
              ? t(
                  `侧栏「实时语音」打给：${known?.title || "面板选好的会话"}。由面板自动选（Superagent：你最近聊过的聊天会话），不用设置。`,
                  `The sidebar call goes to: ${known?.title || "the conversation a panel picked"}. A panel picks it (Superagent: the chat you talked in last); nothing to set.`,
                )
              : t("侧栏「实时语音」是不接 agent 的独立通话。装了 Superagent 面板时，会自动接到你最近聊过的聊天会话。", "The sidebar call is a standalone call. With the Superagent panel it goes to the chat you talked in last.")}
          </div>
        </div>
      );
    }

    const offs = [
      g.slot("settings", Settings),
      g.slot("overlay", CallDialog),
      g.slot("railButton", RailButton),
      g.command({ id: "live-voice.open", title, run: openStandalone }),
      ...(g.slashCommand
        ? [
            g.slashCommand({
              name: "call",
              description: t("和这个会话的 agent 语音通话；通话中再输一次就挂断", "Call this conversation's agent; again during the call: hang up"),
              run: ({ sessionId }) => toggleCall(sessionId),
            }),
          ]
        : []),
      g.on("turn", (turn) => {
        if (turn.sessionId === state.target?.id) void conversation?.turnEnded();
      }),
      g.on("needsInput", ({ session }) => {
        if (!g.sessions.voiceReplies && session.id === state.target?.id) conversation?.waitingForInput();
      }),
    ];
    // The composer's call button, while showInComposer is on. A settings change doesn't re-run setup: look every second
    const shown = () => g.settings.get<boolean>("showInComposer") === true; // off by default: /call reaches it
    let offButton: (() => void) | undefined;
    const syncButton = () => {
      if (shown() && !offButton)
        offButton = g.composerAction({
          id: "live-voice.conversation",
          title: t("语音接入当前会话", "Talk to this agent"),
          icon: <icons.AudioLines className="size-4" />,
          run: ({ sessionId }) => openConversation(sessionId),
        });
      else if (!shown() && offButton) {
        offButton();
        offButton = undefined;
      }
    };
    syncButton();
    const buttonTimer = setInterval(syncButton, 1000);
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
      clearInterval(buttonTimer);
      offButton?.();
      offs.forEach((off) => off());
    };
  },
});

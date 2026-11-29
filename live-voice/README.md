# Live voice

Talk with an AI through SubHub. The shared waveform shows your microphone in blue and the AI’s voice in green, with four lines per side. You can speak while the AI is replying.

![Live call with both voices active](screenshot.png)

1. In **Settings → Add-ons → Live voice**, set the SubHub base URL and a SubHub API Key. The SubHub instance needs to serve `POST /v1/live/sessions` and route the key’s model to an OpenAI project with GPT-Live access. The default model is `gpt-live-1.1`. You can use a SubHub model alias.
2. Select **Talk to this agent** in the conversation’s composer to start a call, or open **Live voice** from the rail or command palette for a standalone call. Allow microphone access when prompted.
3. Use **Mute** to silence the microphone or **Hang up** to end the call and close its window. Minimize the call to a small floating waveform while working in other conversations. Click the waveform to reopen it. **Voice settings** opens the add-on’s settings.

A connected agent receives spoken requests as messages in its existing conversation. It keeps its working directory, history, tools, and permissions. The voice service receives short replies for playback. Pending approvals stay in Gerdr, and work already sent to the agent continues after hangup.

Voice messages use the same waveform icon as the call button. Gerdr automatically passes intermediate remarks to the voice model as quiet context. It asks for speech when you need to review a prompt or when the agent finishes. Agents can optionally use `voice_reply` (or `gerdr voice reply`) for a message that should be spoken immediately.

Set a **Home session** (for example your assistant's session ID) and the sidebar's **Live voice** calls it: the voice model talks and practices with you itself, and passes on only what concerns your work (tasks, progress, things to do), reads back the result and returns to the conversation. The **Call briefing** is added to the voice model's instructions: what you like to do on calls and what to keep in mind. An agent can keep it current with `gerdr addon config live-voice brief=…`. After you hang up, the call is sent to the home session as a "call transcript" if it contains speech that wasn't passed on, and the agent decides what to do with it, such as noting English mistakes in the briefing. **Other home sessions** get the same treatment when you call from their own composer, and a call to any of them starts with the end of the agent's last reply there, so the voice model knows where the conversation left off. A panel can keep both settings current (Superagent points them at its chat conversations).

Choose a voice for the SubHub channel your model uses, or leave the channel default. The voice and speaking pace are set when each call starts. The slower option guides the voice model toward about 0.9× its usual pace. Real-time playback remains unchanged.

SubHub establishes the call. WebRTC carries the microphone and speaker audio between your device and OpenAI.

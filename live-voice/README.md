# Live voice

Talk with an AI through SubHub. The shared waveform shows your microphone in blue and the AI’s voice in green, with four lines per side. You can speak while the AI is replying.

![Live call with both voices active](screenshot.png)

1. In **Settings → Add-ons → Live voice**, set the SubHub base URL and a SubHub API Key. The SubHub instance needs to serve `POST /v1/live/sessions` and route the key’s model to an OpenAI project with GPT-Live access. The default model is `gpt-live-1.1`. You can use a SubHub model alias.
2. To talk to an existing agent, select **Talk to this agent** in that conversation’s composer. Then select **Start call** and allow microphone access. Open **Live voice** from the rail or command palette for a standalone call.
3. Use **Mute** to silence the microphone or **Hang up** to end the call. Minimize the call to a small floating waveform while working in other conversations. Click the waveform to reopen it. **Voice settings** opens the add-on’s settings.

A connected agent receives spoken requests as messages in its existing conversation. It keeps its working directory, history, tools, and permissions. The voice service receives short replies for playback. Pending approvals stay in Gerdr, and work already sent to the agent continues after hangup.

New voice messages have a phone icon in the conversation. Gerdr automatically passes intermediate remarks to the voice model as quiet context. It asks for speech when you need to review a prompt or when the agent finishes. Agents can optionally use `voice_reply` (or `gerdr voice reply`) for a message that should be spoken immediately.

SubHub establishes the call. WebRTC carries the microphone and speaker audio between your device and OpenAI.

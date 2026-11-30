# Live voice

Talk with an AI through a live voice API. The shared waveform shows your microphone in blue and the AI’s voice in green, with four lines per side. You can speak while the AI is replying.

![Live call with both voices active](screenshot.png)

1. In **Settings → Add-ons → Live voice**, set the API URL and an API Key. The API needs to serve `POST /v1/live/sessions` (OpenAI’s live voice API, or a compatible endpoint) and the key needs access to the model. The default model is `gpt-live-1.1`.
2. Select **Talk to this agent** in the conversation’s composer to start a call, or open **Live voice** from the rail or command palette for a standalone call. Allow microphone access when prompted.
3. Use **Mute** to silence the microphone or **Hang up** to end the call and close its window. Minimize the call to a small floating waveform while working in other conversations. Click the waveform to reopen it. **Voice settings** opens the add-on’s settings.

A connected agent receives spoken requests as messages in its existing conversation. It keeps its working directory, history, tools, and permissions. The voice service receives short replies for playback. Pending approvals stay in Gerdr, and work already sent to the agent continues after hangup.

Voice messages use the same waveform icon as the call button. Gerdr automatically passes intermediate remarks to the voice model as quiet context. It asks for speech when you need to review a prompt or when the agent finishes. Agents can optionally use `voice_reply` (or `gerdr voice reply`) for a message that should be spoken immediately.

Every call to an agent works the same way, whether you start it from a conversation's composer (**Talk to this agent**) or from the sidebar: the voice model talks and practices with you itself, passes on what concerns your work (tasks, progress, things to do), reads back the result and returns to the conversation. The add-on's **Long-term memory** goes with every call: who you are, what you like to do on calls, what to keep in mind. It is all the voice model remembers between calls, one per Gerdr project (a call uses the project of the conversation it goes to), and it isn't in any conversation, so clearing one (/clear) doesn't touch it. The call also carries the conversation's latest messages as background (**Recent conversation on a call**, 2000 characters by default), so the voice model knows where the conversation left off. After you hang up, what was said goes into the conversation, and the agent decides what to do with it, such as writing your name or English mistakes into the long-term memory.

The add-on ships a **voice-calls** skill (`skills/voice-calls`): while the add-on is on, every agent knows what a call transcript is and how to keep the long-term memory, with nothing to set up. (Needs a Gerdr that gives agents the skills add-ons bring.)

The sidebar's **Live voice** calls a conversation a panel picks for the project on screen (Superagent: the chat you talked in last in that project); it isn't in the settings form. Without such a panel it is a standalone call.

Choose a voice for the channel your model runs on, or leave the channel default. The voice and speaking pace are set when each call starts. The slower option guides the voice model toward about 0.9× its usual pace. Real-time playback remains unchanged.

The API sets up the call. WebRTC carries the microphone and speaker audio between your device and OpenAI.

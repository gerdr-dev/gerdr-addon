# Voice

Talk to agents on your phone and hear what they did. The settings have a switch each for "Voice input" and "Read aloud": using only one half, turn the other off.

## Voice input

**Hold** the 🎤 right of 📎 (or "Hold to talk" in the middle of the input box) and speak; a bubble above the input box shows the waveform and how long you've recorded, and your words go into the input box as you speak. Doubao re-checks each sentence once you finish it and fixes words in place, so what you see is what will be sent. With SiliconFlow / OpenAI-compatible recognition, text comes a chunk at each pause; on this computer it comes as you speak too.

- **Release**: "Hold to talk" in the middle sends it right away; 🎤 leaves it in the input box to read and edit before sending.
- **Slide up** and release: cancel this take.
- **Slide right** and release: the opposite of releasing (the middle one stays in the input box, 🎤 sends).

"Hold to talk" in the middle shows only on a phone with the input box empty, for saying something and sending it; 🎤 stays when the input box has text, for adding a few more sentences and editing. Each has a "Send on release" switch in the settings, **kept per device**: on by default for the middle one, off for 🎤.

**On a computer, with the keyboard**: hold **right Option** (**right Alt** on Windows) and speak, right under your right thumb. On release the text **stays in the input box unsent**: look it over and press Enter to send; press **Esc** while holding to cancel. It goes into the input box with the cursor, else the current conversation's. It starts only after holding the key alone for a moment (0.2 s), so combinations like ⌥← work as usual. Change the key in the add-on setting "Keyboard hold-to-talk" or in Settings → Shortcuts → "Add-ons" (the same one): click + and press a combination, or press a single modifier (left and right are told apart); delete the key to not use it.

It's more accurate than a phone keyboard because recognition gets this conversation along:

- "My words" in the settings (one per line: product names, people, terms; Chinese works too);
- English words and identifiers from the conversation (its title, the project folder's name, the agent's last reply);
- Doubao also takes the agent's last reply as context;
- "Correction model" (optional, rarely needed): corrects as you speak, handing each finished sentence to a model set up in Gerdr that fixes homophones and terms using the conversation, replaced right in the input box. What you see is what will be sent, so you can send without guessing.

## Read aloud

- **The speaker beside a message**: reads that message paragraph by paragraph, highlighting the one being read; tap a paragraph to go on from there. Agents' replies read only the last paragraph by default (the summary when the work is done).
- **The 🔊 by the input box, tap**: reads this conversation's latest reply, no hunting for its 🔊; tap again to stop. While the agent is still answering (you just asked), a tap waits for it to finish and reads that answer, the 🔊 blinking while it waits; tap again to cancel.
- **The 🔊, hold: auto read on / off** (this device only; the 🔊 takes the theme color while it's on): reads the conclusion whenever any agent finishes a turn, starting with which conversation it is. Several agents running at once are queued, each turn read once, only the latest kept per conversation; those waiting for your approval / answer go first. In "Ding, read when I tap" mode, tap the ▶ at the top, or a Bluetooth headset's / steering wheel's "next track".
- What's read is the text without Markdown: code is "code on screen", links and long paths aren't read out letter by letter.

When the App goes to the background or the screen locks, the system pauses the page and nothing can be read: keep it in a car mount with Gerdr in front.

## Recognition

Pick one of three under "Recognize with" in the settings:

- **Doubao (default)**: streaming, words appear as you speak; see below.
- **SiliconFlow / OpenAI-compatible**: any service with OpenAI's `/audio/transcriptions` API. SiliconFlow defaults to `FunAudioLLM/SenseVoiceSmall`, free, just fill in an API key; OpenAI defaults to `gpt-4o-mini-transcribe`; "Other" connects Groq, a local whisper server and the like: fill in the API address (a local server needing no key can leave it empty). These APIs take whole clips only, so each pause in your speech (about 0.6 s) sends that chunk to be recognized, and text comes a pause later than with Doubao; a long stretch without pausing is cut every 25 seconds too. OpenAI and "Other" also get "My words" and the conversation's English words as a prompt; SiliconFlow's API takes no prompt.
- **This computer (X-ASR, offline, Chinese + English)**: Mandarin and English, mixed as well, with punctuation, words showing as you speak; the most accurate of the two on this computer, and the faster. Picking it downloads about 180 MB (the model and its runtime, both checked by hash); in use it takes about 550–800 MB of memory. "My words" and the conversation's English words are used as hints (of a word with digits, only the letters); a new one makes it load the model again, and that time the first words come about half a second later, with nothing of the recording lost. macOS, Windows and Linux, x64 and arm64. The rest is as for TinyASR below: no key, the recording goes to no cloud service, and the phone uses the computer's model.
- **This computer (TinyASR, offline, smaller)**: no key, no cost; the recording is recognized on the computer Gerdr runs on and goes to no cloud service (with a "Correction model" on, the recognized text still goes to that model). Picking it downloads the model of the language you choose (about 37 MB, from Hugging Face or a mirror when that can't be reached, checked by hash); the line under the add-on's name shows how far it is, and from then on it works offline. Talking on the phone uses the computer's model too. Words appear as you speak and may change until settled; "My words" and the conversation's English words are used as hints (not when the language is English: the search that uses them drops sentences of fast speech). It hears one language at a time (Mandarin, Cantonese, English, Japanese, Korean) and gets somewhat more wrong in Mandarin than the SenseVoice that SiliconFlow uses, more so with languages mixed: for Chinese and English use X-ASR above, and when accuracy matters most, a cloud one. Reading aloud is unaffected and keeps the service picked under "Read with".

X-ASR is [Gilgamesh-J/X-ASR](https://github.com/Gilgamesh-J/X-ASR) (Apache-2.0, the 960 ms streaming model, int8), run by [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) (Apache-2.0). Measured on 90 real utterances mixing Chinese and English: 11.7% errors, against 16.5% for TinyASR.

TinyASR is Telegram's [TinyASR](https://github.com/dkaraush/tinyasr) (Apache-2.0), run as WebAssembly in the add-on's background process, the same on every platform; the process is there only while this recognizer is picked, and exits when you pick another (needs Gerdr 0.2.113 or newer). Models are kept in `~/.gerdr/addon-data/voice`; delete them and they are downloaded again.

**Doubao (Volcengine)** uses the streaming speech recognition model 2.0: in China, about ¥1 an hour; it recognizes with this conversation (the agent's last reply, the conversation's title) as context, and re-checks each finished sentence with the non-streaming model. In the Volcengine console → Doubao Speech → Speech recognition, enable "Streaming speech recognition" (not recorded-file recognition) and fill in the API key (old console: Access Token + App ID).

Microsoft Azure used to be a choice too, but its streaming results were too rough and needed the whole take re-recognized after release, which replaced the words you saw while speaking, so it was dropped. Azure is now only for reading aloud.

**Correction model** (optional): each finished sentence goes to a model set up in Gerdr (Settings → Models) that fixes homophones and terms using the conversation. With it on, releasing waits for the last sentence to be corrected, the bubble showing how long it took; off, there's no such step.

## Reading aloud with

- **Doubao (Volcengine, default)**: speech synthesis model 2.0, the same key as recognition (speech synthesis is enabled separately in the console). A paragraph is ready in about 2 seconds; voices and speed can be picked.
- **Xiaomi MiMo**, **Microsoft Azure**: each with its own key.
- **SiliconFlow / OpenAI-compatible**: any service with an `/audio/speech` API, sharing "Provider / API key / API address" with recognition. SiliconFlow defaults to `FunAudioLLM/CosyVoice2-0.5B` with 8 preset voices (anna, claire, alex…), which change with the reading model; for a cloned voice you uploaded, pick "Custom…" and fill in `speech:…`. OpenAI defaults to `gpt-4o-mini-tts` with the coral voice.

## Settings

Two switches, "Voice input" and "Read aloud": the half that's off doesn't even show its buttons. Under each, only the chosen provider's fields show; **Preview** reads a sentence with the reading settings.

Needs a Gerdr with `g.socket`, hold-type commands (`g.command`'s `release`, `g.ui.Shortcut`, for keyboard hold-to-talk), `g.llm`, `g.sessions.reply`, `g.audio.unlock` and composerAction's `place` / `render`; on Android, an App version that allows the microphone. The desktop App needs a version after 0.2.50 (from gerdr f48ecc4 on, `http://gerdr` counts as a secure page; before that the page has no microphone API and 🎤 says it can't be used).

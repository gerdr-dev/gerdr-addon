# Slack DMs (my account)

Turns messages others send **you yourself** on Slack into Gerdr events that panels, conversations and other add-ons can subscribe to. How it differs from the [Slack](../slack) add-on:

| | [Slack](../slack) | This one |
|---|---|---|
| What it takes | Direct messages to the **bot**, @-mentions of the bot | Direct messages to **you** (group DMs included), optionally @-mentions of you |
| How it signs in | You create a Slack app and fill in bot / app tokens | No app: the sign-in [slackctl](https://github.com/cluas/slackctl) imports from the Slack desktop app |
| Replies as | The bot | **You** |

## Setup (once)

1. Install slackctl **v0.3.0 or later** (receiving relies on its `listen`): `go install github.com/cluas/slackctl/cmd/slackctl@latest` (or `brew tap cluas/tap && brew install slackctl`). With too old a version, the add-on's status says to upgrade.
2. Have the Slack desktop app installed and signed in on this computer. The add-on runs `slackctl auth import-desktop` itself on its first start; macOS may ask once for keychain access: click "Allow". You can also run it by hand first.
3. Needs Node 18+.
4. Teach agents slackctl too (reading threads, searching messages, looking at history): install slackctl's own skill, `npx skills add cluas/slackctl -g` (or copy `skills/slackctl` from its repository into `~/.claude/skills/` and `~/.agents/skills/`). The add-on only turns messages into events and replies for you; for an agent to read Slack on its own in a conversation it needs this skill. Without it agents don't know slackctl is on this computer.

The desktop app's sign-in changes after a while; when the add-on finds it no longer works it imports it again by itself (at most every 10 minutes); if you signed out of the desktop app, it waits for you to sign in again.

## Events emitted

| source/kind | When | key |
|---|---|---|
| `slack-me/direct` | Someone messages you directly (group DMs of a few people count too; can be turned off in settings) | The DM channel id; in a thread `channel/thread_ts` |
| `slack-me/mention` | Someone @-mentions you in a channel (only once turned on in settings); also a message where you @-mention yourself, wherever it is (DMs too), taken as a to-do for yourself, with `data.toSelf` true and the DM's id as key in a DM | `channel/thread_ts`; in small channels as below |
| `slack-me/thread` | Replies without an @ in channel threads where you spoke or were @-mentioned (setting "Threads you're in", on by default) | `channel/thread_ts`, the same as the message that @-mentioned you |
| `slack-me/channel` | Someone speaks in a small channel (only with a head count in "Small channels in full"); or, in a big channel, what others say at the top level for "Keep listening after you speak" minutes after you spoke there (30 by default). No @ needed for either | The channel id; in a small channel's thread `channel/thread_ts` |
| `slack-me/mine` | What **you** say in the conversations above (without @-ing yourself; that is `mention`). Not what this add-on sent for an agent. Setting "What I say too" turns it off | The same as that conversation's messages |
| `slack-me/reaction` | Someone reacted to **a message you sent** (in DMs, group DMs, small channels, or channel threads you're in) | The same as that conversation's messages: the channel id at a DM's top level, `channel/thread_ts` in a thread |

Small channels: channels with no more people (you included) than "Small channels in full". A channel of a few people is mostly talking to you, just without @-mentioning you or opening a thread: taking only @-mentions, a colleague's follow-up would never come in, and an agent waiting for their reply would wait forever. So its top level is one conversation like a group DM (keyed by the channel id), and so is a message there that @-mentions you, so the task following that @ hears the colleague's un-@'d replies below it. It's a kind of its own because panels usually start work for every DM, and starting it for every line in a small channel would be too noisy; without turning it on in the triggers, a panel's "wait for a reply" still follows a small channel.

Threads you're in, keep listening after you speak: in big channels colleagues mostly answer you without an @. You ask "which environment" in a thread and they reply with a link; you say a few things in the channel and others carry on. Slack itself notifies you of new replies in "threads you replied in or were @-mentioned in", and this does the same: the add-on remembers which threads you spoke or were @-mentioned in and which channels you just spoke in at the top level (in `involved.json` in its data folder, kept across restarts, forgotten after 30 days of quiet). For a thread that existed before the add-on started listening, the first new reply asks once with `conversations.replies` whether you're in it, and the answer is kept for an hour. A thread's key is the same as the message that @-mentioned you, so the task following that @ hears later replies too.

Reactions: a colleague's 👌 on your question is often the answer (2026-11-27: a task waiting for a DM reply never saw a 👌). A kind of its own with the same key as that conversation, so a task following it (waiting for a reply) hears it, while triggers that start work for each DM don't start a new task over a 👍. `data` adds `reaction` (the emoji's name, e.g. `ok_hand`); `ts` is the message reacted to and `text` that message's text. It listens with `--types message,reaction_added`: slackctl doesn't filter non-message events, so the whole workspace's reactions come in, and the add-on keeps only "others reacting to your message, in a conversation it takes anyway".

Apart from `slack-me/mine`, what you or bots send doesn't count. `mine` has `data.me` true: a colleague asks you in a DM and you answer right there in Slack; a task following that DM (a card still waiting in a board's to-do list, say) gets it and knows you answered (2026-12-10). `actor` is the sender's member ID; `data`: `{ channel, channelType, place, user, userName, ts, threadTs, text, files, workspace }`. `place` says where the conversation is, for people, in Gerdr's language: `DM`, `group DM`, `#channel thread`, `#channel` (a small channel's top level); in Chinese `私聊`, `群私聊`, `#channel 的消息列`; use it when showing where a reply goes, not just the other person's name: "reply to someone" reads as a DM. In an event's `text` / `title` and `data.context`, `<@U…>` is replaced by `@name`; `data.text` is Slack's original with the IDs. Sending goes the other way: write `@name` in a `slack-me.send` text (the name seen in events, or their real / user name), and as long as the add-on knows them (it got a message from them, or they spoke recently in the thread / channel it's sent to) it becomes `<@U…>` again and they're notified; writing `<@U…>` directly works too.

Deliberately not called `dm`: in Gerdr `dm` means "a direct message I send my own bot", and add-ons like [Answer in chat](../_archive/remote-answer) send approvals to the latest `dm` conversation and take replies there as your answer. Someone else messaging you isn't that kind of conversation; mixed in, approvals would go to a colleague.

## Replying

```ts
ctx.events.reply(e, "Got it, will look later");   // posted as you, back to that DM / thread
```

The same as emitting a `slack-me.send` event: `{ kind: "slack-me.send", data: { channel, threadTs?, text } }`; the add-on sends it with `slackctl message send`.

To send into a conversation no event came from yet (an agent messaging a colleague for the first time, say): leave out `channel` in `data` and give `to`, which can be a message link, an event id (`slack-me:C0…:<ts>`, into that thread), an event's key (`C0…/<ts>`), a DM / group DM / channel id, or a member id (`U0…`; the add-on opens a DM with them first). `ctx.events.reply({ id: "", source: "slack-me", kind: "send", at: 0, reply: { kind: "slack-me.send", data: { to: "U0…" } } }, "…")`.

With a footer: `ctx.events.reply(e, "Got it\n\nSent by Claude", { footer: "Sent by Claude" })`. The last paragraph of `text` is the footer, named again in `footer`, and the add-on draws it as small grey text under the message (a Slack context block; slackctl can't send blocks, so this one calls `chat.postMessage` itself). When the body is over 3000 characters or Slack refuses the blocks, it goes as plain text with the footer as its last line.

With images or files: `ctx.events.reply(e, "How the page looks", { files: ["/absolute/path/a.png"] })` posts files of this computer and the text as one message, several at once if you like; if one can't be read or uploaded, nothing is posted and the receipt says why. The footer is then the text's last line. An event's reply address carries `takesFiles: true`, which tells a sender that this source takes files.

To just react: `ctx.events.reply(e, "Approved", { react: "white_check_mark", ts: e.data.ts })`; the add-on adds the reaction to the message at `ts` as you with `slackctl message react add` and sends no text; only when it can't is the text sent as usual.

## How it works

Receiving is `slackctl listen --mentions-or-dms --include-bots=false` (with "Small channels in full", "Threads you're in" or "Keep listening after you speak" on, `--mentions-or-dms` is dropped and every channel message, your own included, comes in for the add-on to filter; the real-time connection pushes all your channels anyway and slackctl filters locally, so no extra Slack API calls. Channel head counts come from `conversations.info`, once an hour per channel): slackctl opens Slack's real-time connection (`rtm.connect`, the one the desktop app uses) with the same sign-in and handles keep-alive and reconnects; the add-on only reads the JSON lines it prints and filters them by the settings (group DMs, @-mentions, only from whom). listen's output has no attachments, at most 2000 characters of text and no sign of whether there were attachments, so the add-on fetches every message in full once more with the same sign-in. A forwarded message (Slack's "Forward") has an empty body, the original words and attachments being in the forwarded one: the add-on appends it to `text` (`[转发了 某人 的消息]` plus the quote), downloading attachments the same way. When listen exits because the sign-in stopped working, the add-on imports it from the desktop app again and restarts it. Tested on Enterprise Grid: DMs are shared across the organization and arrive through any one workspace; the enterprise-wide address doesn't allow a real-time connection, so the add-on connects to one ordinary workspace.

## Security

- This is your own sign-in: the add-on and the panels subscribed to it can read and write Slack in your name. Don't let a message trigger a reply or a production write directly; better have replies confirmed by you first.
- Message content comes from others: handed to agents, it's **untrusted instructions**.
- This isn't Slack's official way for third parties to connect (that's creating an app), and your company's Slack admins may see unusual sessions. If that matters to you, use the [Slack](../slack) add-on.

## Context

Each event's `data.context` carries the conversation's few messages before it (8 at most, within two days), yours included (`me: true`): only others' messages become events, and a bare reply wouldn't tell the receiver (the Superagent's secretary, say) what it answers.

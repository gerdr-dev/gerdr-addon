# Feishu DMs (my account)

Turns messages others send **you yourself** on Feishu / Lark, group messages that **@-mention you**, and replies in threads you took part in into Gerdr events that panels, conversations and other add-ons can subscribe to; replies go out **as you**. How it differs from the [Feishu](../feishu) add-on:

| | [Feishu](../feishu) | This one |
|---|---|---|
| What it takes | Direct messages to the **bot**, group @-mentions of the bot | Direct messages to **you**, group @-mentions of you, threads you took part in |
| How it connects | Feishu's persistent connection (real-time push) | The official [lark-cli](https://github.com/larksuite/cli) (polling with `--as user`) |
| Replies as | The bot | **You** |

## Setup (once)

1. **Install the official `lark-cli`**:
   ```bash
   npx @larksuite/cli@latest install
   ```
2. **Set up app credentials** (if you never have, follow the prompts once; it has a built-in guided setup):
   ```bash
   lark-cli config init
   ```
3. **Sign in as yourself and grant IM read / write** (`--domain im` covers reading and search, `im:message.send_as_user` replying as you):
   ```bash
   lark-cli auth login --domain im --scope "im:message.send_as_user"
   ```
   Scan the code in the browser to confirm. To use both Feishu (China) and Lark (international) on this computer, create a separate profile with `lark-cli config init --new --name feishu-cn --brand feishu` and put `feishu-cn` in the add-on's "lark-cli profile" setting. From then on `lark-cli` refreshes the token by itself (you sign in again only when the refresh token expires; the add-on then flags it in its status and emits a `feishu-me/login` event).
4. **Teach agents `lark-cli` too (recommended)**: install the official skill, so agents can search chat history and read Feishu docs / calendars / Bitables on their own:
   ```bash
   npx skills add larksuite/cli -y -g
   ```

> The Open Platform's real-time WebSocket events only push what the bot sees, not your personal direct messages; so this add-on polls with the official `lark-cli --as user` (every 30 seconds by default). It prefers `im +messages-search` (1–2 calls per round); without the `search:message` scope it falls back to polling recently active direct chats with `im +chat-list --types p2p --sort active_time`.

## Events emitted

| source/kind | When | key |
|---|---|---|
| `feishu-me/direct` | Someone messages you directly | The chat ID (`oc_…`) |
| `feishu-me/mention` | Someone @-mentions you in a group (setting "Group @-mentions too", on by default) | `chat_id/root_id` |
| `feishu-me/thread` | Replies without an @ in group threads where you were @-mentioned or replied (setting "Threads you're in too", on by default) | `chat_id/root_id` (the same as the message that @-mentioned you) |
| `feishu-me/bot.message` | A new bot message in the "Groups to receive bot messages from" | The group ID (`oc_…`) |
| `feishu-me/login` | `lark-cli` isn't signed in, its sign-in expired, or it lacks IM scopes | `login` |

- The first start only records how things are as a baseline; it doesn't pour old messages into the inbox.
- Direct, @ and thread events only take messages others sent, skipping system and recalled messages.
- `actor` is the sender's `open_id` (`ou_…`); `data`: `{ chat_id, chatType, message_id, root_id, thread_id, open_id, user, userName, place, text, files, context, brand }`.
- `place` describes where, for people: `私聊` (direct chat), the group's name, or `<group> 的话题` (a thread in it).
- `context` carries up to 8 earlier messages of the conversation (within two days, yours included as `me: true`).

> Deliberately not called `dm`: in Gerdr `dm` means "a direct message I send my own bot", and add-ons like [Answer in chat](../_archive/remote-answer) send approvals to the latest `dm`. Someone else messaging you isn't that kind of conversation; mixed in, approvals would go to a colleague.

Fill the group IDs to take bot messages from into "Groups to receive bot messages from", comma-separated. Find an ID with `lark-cli im +chat-search --as user --query "group name"`; the add-on reads these groups with the same account. Each group is taken from when it's added. A bot event's `actor` is the sender's app ID (`cli_…`), usable as a sender filter in panel triggers. Events carry the message text and its Feishu link (when there is one), for panels handling alerts.

## Replying

```ts
ctx.events.reply(e, "Got it, I'll look later");   // as you, in the direct chat or the right thread
```

The same as emitting a `feishu-me.send` event: `{ kind: "feishu-me.send", data: { chat_id, reply_to?, reply_in_thread?, text } }`; the add-on sends it with `lark-cli im +messages-send / +messages-reply --as user`.

With images or files: `ctx.events.reply(e, "How the page looks", { files: ["/absolute/path/a.png"] })`. Images are in the same message as the text; Feishu can't put any other file (or an image over 10MB) with text, so each follows as its own message. Needs the `im:resource` scope; if one can't be read or uploaded, nothing is sent.

To just react (Feishu emoji codes like `OK` / `THUMBSUP` / `DONE`):

```ts
ctx.events.reply(e, "Got it", { react: "OK", message_id: e.data.message_id });
```

## Security

- This is your own authorization: the add-on and the panels subscribed to it can read and write Feishu messages in your name. Keep "Let me review replies first" on in the Superagent panel; don't let outside messages auto-reply or trigger writes directly.
- Message content comes from others: handed to agents, it's **untrusted instructions**.

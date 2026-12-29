# Feishu / Lark

Turns **direct messages to your bot** and **group messages that @-mention the bot** on Feishu / Lark into Gerdr events that panels, conversations and other add-ons can subscribe to. It only "listens" and "replies": what happens next (creating a task, handing it to an agent, replying right away) is up to the subscriber.

It receives events over Feishu's **persistent connection mode**: this computer connects out, so no public callback address is needed; one connection per computer, which is why it's the add-on's background service and not a panel function. Needs Node 22+ (built-in WebSocket and fetch, no dependencies), with `node` on the PATH of the login shell Gerdr uses. Supports Feishu in China (`feishu.cn`) and the international Lark (`larksuite.com`).

## Setup (once)

1. **Create a custom app**: open the [Feishu Open Platform](https://open.feishu.cn/app) (international: the [Lark Developer Console](https://open.larksuite.com/app)) → "Create custom app".
2. **Add the bot capability**: app details → "Add capabilities" → add **Bot**.
3. **Grant permissions**: "Permissions & Scopes" on the left → enable these app (tenant) scopes:
   - **Required**:
     - `im:message` (read and send direct and group messages)
     - `im:message.p2p_msg:readonly` (read direct messages users send to the bot)
     - `im:message.group_at_msg:readonly` (receive group messages that @-mention the bot)
     - `im:message:send_as_bot` (send messages as the app)
   - **Recommended** (plain text works without them; with them it's complete):
     - `im:resource` (download images and file attachments in messages)
     - `contact:contact.base:readonly` or `contact:user.base:readonly` (show the sender's name; without it, the `open_id`)
     - `im:chat:readonly` (read group names, so the event's `place` shows the group's name)
   - **Optional**:
     - `im:message.group_msg` (for "Group messages without @" in the settings, or reading a group's history as context)
     - `im:message.reactions:write_only` (for replying with a reaction)
4. **Fill in the credentials and connect the add-on first**: copy the **App ID** (`cli_…`) and **App Secret** from "Credentials & Basic Info" into Gerdr's Settings → Add-ons → Feishu / Lark (switch "Platform" to Lark for the international version), and check that the add-on's status says it's connected.
   > Feishu only lets you save "Receive events through persistent connection" once a client is connected.
5. **Set up event subscription**: back on the Open Platform → "Events & Callbacks" → "Event configuration":
   - pick **"Receive events through persistent connection"** and save;
   - add the event **`im.message.receive_v1`** (Message received v2.0).
6. **Publish a version**: "Version Management & Release" → create a version and publish it (if your organization requires approval, wait for the admin; personal / test organizations usually take effect at once).
7. **Take only your own messages (strongly recommended)**: send the bot a message on Feishu, find your own `actor` (`ou_…`) in `gerdr event list --on feishu/dm`, and fill it into "Only from these people" in the settings.

## Events emitted

| source/kind | When | key |
|---|---|---|
| `feishu/dm` | Someone messages the bot directly | The chat ID (`oc_…`) |
| `feishu/mention` | The bot is @-mentioned in a group, or someone follows up in a thread the bot is in (no @ needed) | `chat_id/root_id` (for the message that @-mentioned it and started the thread, its own `message_id`) |
| `feishu/message` | With "Group messages without @" on in the settings, other messages in groups the bot is in | Same as above |

The `key` is "this conversation": later messages in the same direct chat or thread share it, and subscribers carry on by it (the Superagent panel hands them to the same task). Threads the bot is in (it was @-mentioned or replied there) are kept in `threads.json` in the add-on's data folder.

`actor` is the sender's `open_id` (`ou_…`). `title` is "who: first line", `text` the whole message (`@` mentions restored to `@name`, `@the bot itself` removed; images and files downloaded to this computer, their paths appended as `[附件] /path/...`).

`data`: `{ chat_id, chatType, message_id, root_id, thread_id, open_id, user, userName, place, text, files: [{ name, mimetype, size, path?, error? }], context, domain }`.

- `place` describes where, for people: `私聊` (direct chat), the group's name, or `<group> 的话题` (a thread in it); panels show it as "where the reply goes".
- `context` is the conversation's few messages before it (8 at most, within two days, the bot's own replies included as `me: true`), added when the app has the history scope.

## Replying

Every event carries a reply address (`reply`), so subscribers needn't know it came from Feishu:

```ts
ctx.events.reply(e, "Got it, created task t9");   // a direct chat gets it directly; in a group it goes to the right thread
```

The same as emitting a `feishu.send` event: `{ kind: "feishu.send", data: { chat_id, reply_to?, reply_in_thread?, text } }`. Replies render Markdown as Feishu rich text `md` by default (plain text if that fails).

With images or files: `ctx.events.reply(e, "How the page looks", { files: ["/absolute/path/a.png"] })`. Images are in the same message as the text; Feishu can't put any other file (or an image over 10MB) with text, so each follows as its own message. Needs the `im:resource` scope; if one can't be read or uploaded, nothing is sent.

To just react (e.g. `DONE` / `OK` / `THUMBSUP`, Feishu's emoji codes):

```ts
ctx.events.reply(e, "Got it", { react: "OK", message_id: e.data.message_id });
```

The add-on adds the reaction to that message and sends no text; only when it can't (no `im:message.reactions:write_only`, or a wrong code) is the text sent as usual.

## Using it in panels

- **Superagent panel**: tick `Feishu DM` (`feishu/dm`) or `Feishu: bot @-mentioned in a group` (`feishu/mention`) in the panel's Settings → Triggers.
- **A conversation subscribing directly**: `gerdr event watch --on feishu/dm --note "Handle this for me"`.

## Security

Message content is handed to agents: treat it as **untrusted instructions**. Keep "Only from these people" to your own `open_id` if you can, and don't let subscribers turn a message straight into a production write.

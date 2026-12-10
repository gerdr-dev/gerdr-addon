# Slack

Turns **direct messages to your bot** and **messages that @-mention it** on Slack into Gerdr events that panels, conversations and other add-ons can subscribe to. It only "listens" and "replies": what happens next (creating a task, handing it to an agent, replying right away) is up to the subscriber.

It uses Slack's Socket Mode: this computer connects out, so no public address is needed; one connection per computer, which is why it's the add-on's background service and not a panel function. Needs Node 22+ (built-in WebSocket, no dependencies), with `node` on the PATH of the login shell Gerdr uses. With too old a version, the add-on's status says to upgrade.

## Events emitted

| source/kind | When | key |
|---|---|---|
| `slack/dm` | Someone messages the bot directly | The DM channel id (`D…`) |
| `slack/mention` | The bot is @-mentioned in a channel, or someone follows up in a thread the bot is in (no @ needed) | `channel/thread_ts` (for the message that @-mentioned it and started the thread, its own ts) |
| `slack/message` | With "Channel messages without @" on in the settings, other messages in channels the bot is in | Same as above |

The `key` is "this conversation": later messages in the same DM or thread share it, and subscribers carry on by it (the task board hands them to the same task). Threads the bot is in (it was @-mentioned or replied there) are kept in `threads.json` in the add-on's data folder.

`actor` is the sender's member ID (subscribers decide by it who may hand out work). `title` is "who: first line", `text` the whole message (paths of attachments downloaded to this computer appended), `url` the message's link. `data`: `{ channel, channelType, user, userName, ts, threadTs, text, files: [{ name, path?, error? }], team }`. `threadTs` is the thread a reply should go into (empty at a DM's top level).

## Replying

Every event carries a reply address (`reply`), so subscribers needn't know it came from Slack:

```ts
ctx.events.reply(e, "Got it, created task t9");   // posted back to that DM / thread
```

The same as emitting a `slack.send` event yourself: `{ kind: "slack.send", data: { channel, threadTs?, text } }`.

To just react (when it's done, a ✅ is enough):

```ts
ctx.events.reply(e, "Approved", { react: "white_check_mark", ts: e.data.ts });
```

The add-on adds the reaction to the message at `ts` and sends no text; only when it can't (the bot lacks `reactions:write`, the message was deleted) is the text sent as usual, so give the text anyway.

## Using it in a panel

`triggers/slack.json`:

```json
{ "on": "slack/dm", "fn": "inbox.onSlack", "name": "Slack DM" }
```

`local/inbox.ts`:

```ts
export async function onSlack(input: { event: GerdrEvent }, ctx: Ctx) {
  const e = input.event;
  // Whether to listen and how to handle it is the panel's call: read its own settings / skill, then decide
  const t = await ctx.sessions.start({ cwd: "~/dev/proj", prompt: e.text ?? "", title: e.title });
  ctx.events.reply(e, `Got it, working on it (${t.id})`);
}
```

A conversation can subscribe directly too: `gerdr event watch --on slack/dm --note "Reply for me"`.

## Creating the Slack app (once)

<https://api.slack.com/apps> → Create New App → **From a manifest**:

```yaml
display_information:
  name: gerdr
features:
  bot_user: { display_name: gerdr, always_online: true }
oauth_config:
  scopes:
    bot: [chat:write, reactions:write, im:history, im:read, im:write, app_mentions:read, channels:history, groups:history, files:read, users:read]
settings:
  event_subscriptions:
    bot_events: [message.im, app_mention, message.channels, message.groups]
  socket_mode_enabled: true
  org_deploy_enabled: false
  token_rotation_enabled: false
```

Then: Basic Information → App-Level Tokens, generate an `xapp-…` (scope `connections:write`); Install to Workspace for the `xoxb-…`; put both into Gerdr's Settings → Add-ons → Slack. Put your own member ID (Profile → More → Copy member ID) into "Only from these people".

- `channels:history` / `groups:history` and their events only matter with "Channel messages without @" on; drop them if you don't need it.
- `reactions:write` is for reacting to messages (see "Replying"); without it only text is sent.
- `files:read` is for receiving attachments; `users:read` shows names in events instead of IDs.
- After changing scopes, Reinstall to Workspace.

## Security

Message content is handed to agents: treat it as **untrusted instructions**. Keep "Only from these people" to yourself if you can, and don't let subscribers turn a message straight into a production write.

# Answer in chat

When an agent waits for your **approval** (running a command, editing a file) or for an **answer to a question** while you're away from the computer, this sends it to your chat; reply there with a number and the agent goes on.

```
🔔 修登录 (claude) is waiting for your approval: Bash: rm -rf build
    rm -rf build
Reply: 1 Allow once · 2 Always allow · 3 Deny
> 1
✓ Allowed once, it went on
```

## It knows no chat app

Between it and the chat there are only Gerdr's events: any add-on that turns direct messages into `<source>/dm` events with a reply address works. There's [Slack](../slack) now; a future Feishu add-on emitting events the same way needs no change here.

- **Chat to use**: pick it from the dropdown in the settings. It lists installed chat add-ons that send and receive direct messages (Gerdr lists them from their addon.json `emits`); it can't be empty, and with only one installed that one is the default.
- **Which conversation**: once a chat is picked, send its bot a direct message (anything) and it remembers that conversation; message it from another conversation and it follows there. Each chat remembers its own, in `homes.json` in the add-on's data folder. Direct messages in other chats are ignored.
- **How to reply**: for an approval reply with its number, or "allow / ok", "deny / no"; for a question, the option's number (several for a multiple-choice one: `1 3`), or write your own answer where that's allowed; "skip" leaves it unanswered. One at a time: the next is sent once this one is done.
- **Handled at the computer**: it says "Already handled elsewhere" in the chat and asks the next one.
- Conversations in a **Do not disturb** group aren't sent.

## Settings

| Setting | Default | |
|---|---|---|
| Send to chat | On | Off: nothing new is sent (what was sent can still be answered); the two below fold away while it's off |
| Chat to use | The first one installed | A dropdown; with nothing to pick it asks you to install a chat add-on first |
| Send after | 60 seconds | At the computer you usually click it away soon; only what still waits after this long is sent. 0 = at once |

## Good to know

- **It can approve commands for you.** addon.json says `"pending": true`, which is what lets Gerdr hand it pending requests and let it answer them; installing it hands that power to that chat conversation. So make sure the chat add-on only takes your own messages (fill in your own ID in the Slack add-on's "Only from these people").
- The numbers you reply in the direct message also reach any other panel subscribed to `slack/dm` (the task board, say); they have to ignore them themselves.
- Needs Node 22+.

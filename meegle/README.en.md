# Meegle (Feishu Project)

Turns what's new for you on Meegle into Gerdr events for whoever subscribes (the Superagent panel's inbox, say: the secretary reads it and decides which task takes it).

| Event | When |
|---|---|
| `meegle/todo` | A new to-do for you: a bug assigned to you, a requirement node / subtask that reached you. One that left and came back (a bug reopened, a node sent back) counts too |
| `meegle/comment` | A new comment by **someone else** on your to-do work items; still watched for 7 days after the item leaves your to-dos (QA replying under a bug you just fixed, say) |
| `meegle/login` | The meegle CLI's sign-in expired: run `meegle auth login` in a terminal |

- An event's `key` is the work item (`myspace/12345678`); a to-do and its later comments share it, so whichever task took the first gets the rest.
- Screenshots in comments and descriptions are downloaded to this computer, their paths put in the text and `data.files`, so agents can look at them.
- A reply (`meegle.comment`) is posted as a comment on that work item, as you. With `files` (absolute paths on this computer), images go in the comment's text and any other file as its attachment (a comment takes one; more get a comment each).
- The first run only notes how things are; it doesn't send the whole backlog of to-dos at once.
- A failed check (offline, rate-limited, the computer asleep) misses nothing: each check compares with the last **successful** one; an event that couldn't be sent isn't marked as sent and goes out next round with the same event id, which subscribers de-duplicate. Only a to-do that appears and disappears between two checks (assigned and taken back within 5 minutes) goes unseen.

## Requirements

Install the meegle CLI and sign in (needs Node 18+):

```
npm i -g @lark-project/meegle
meegle auth login
```

The add-on only calls `meegle` and stores no token. If it can't find `meegle`, put its absolute path (`which meegle`) in the settings.

## Settings

- **Check every**: 5 minutes by default. Each check reads the to-do list once, then the comments of each watched work item.
- **Comments too**: off, only `meegle/todo` is sent.
- **meegle path**: empty looks on PATH, in Homebrew and in node folders installed by version-fox / nvm.

Log: `~/.gerdr/logs/addons/meegle.log`; state (the to-dos noted, the comments seen) and downloaded attachments are in the add-on's data folder.

# GitLab MR

Reports the state of the MRs **someone is waiting on**: open or merged, the pipeline, how many comments others left, conflicts, whether it needs a rebase, whether it can be merged. A conversation waits with `gerdr wait`, a panel with a trigger that has `until`, until that state meets the condition they wrote, and gets woken up when it does. It checks the state as it is, so starting to wait late misses nothing: a condition already met wakes it at once. With nobody waiting, it checks nothing.

## Setup

- Install [glab](https://gitlab.com/gitlab-org/cli) and sign in to every GitLab you use: `glab auth login --hostname gitlab.example.com`. The add-on uses glab's sign-in and stores no token itself; several GitLabs are fine.
- Node 18+.

## Usage

In any conversation, after opening an MR:

```bash
gerdr wait gitlab 'gitlab.example.com/group/repo!34' \
  --until "state != 'opened' || pipeline == 'failed' || reviews > 0 || need_rebase" \
  --note "Handle comments and the pipeline; clean up after the merge"
```

Write the key after the MR's URL (`https://gitlab.example.com/group/repo/-/merge_requests/34` → `gitlab.example.com/group/repo!34`). When the condition holds, the conversation gets a message with the MR's fields as they are now, the latest comments and, if the pipeline failed, the end of the failed job's log; that wait ends with it. To keep waiting, write the next condition from the values in the message and wait again, e.g. `reviews > 3` (3 now).

The condition is a JS expression with each field as a variable; strings need quotes. The comment list can be filtered, e.g. "left by others, not resolved yet": `notes.some(n => n.author != me && n.resolvable && !n.resolved)`.

The reply says whether the add-on took the key, the state now and whether the condition holds. `gerdr wait list` shows what you're waiting on, `gerdr wait sources` every field.

A panel writes a trigger file: `{"source":"gitlab","key":"…","until":"…","fn":"…"}`.

## Fields

| Field | Meaning |
|---|---|
| `state` | opened / merged / closed / locked |
| `draft` | Whether it's a draft |
| `pipeline` / `pipeline_id` | The head pipeline's status (none / running / success / failed …) and id |
| `reviews` | Comments left by others |
| `unresolved` | Unresolved discussions |
| `last_note` | The id of others' latest comment |
| `conflict` / `need_rebase` / `mergeable` | Has conflicts / needs a rebase first / GitLab says it can be merged now |
| `approvals` | How many approved |
| `head` / `target` | The head commit's sha / the target branch |
| `me` | Who glab is signed in as |
| `notes` | The latest 100 comments, each `{id, author, body, resolvable, resolved, path, line, created}` |

Gerdr asks it about each MR someone waits on every minute (`addon.json`'s `poll`), and at once for a wait that just started. The add-on only answers "what this MR looks like now" and keeps nothing.

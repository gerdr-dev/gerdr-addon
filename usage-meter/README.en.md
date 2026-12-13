# Usage

A button in the leftmost column that always shows your Claude Code and Codex plan limits, no typing /usage in a conversation.

![Usage](screenshot.png)

## The button

One row per account, stacked: Claude Code, Codex, then other agents with plan limits (Antigravity, say). Each row is the agent's logo (Claude's orange starburst, Codex's cloud logo, Antigravity's own logo, any other agent its initial on a gray tile) followed by a number: the percent used of the window that runs out first (whichever of the 5-hour and weekly ones is more used). The number is gray normally, yellow from 70%, red from 90%; "–" means no data. Like a status bar, a glance tells you whose limit it is and how much is used.

The button grows with the rows: one account takes one slot, two or three make it taller. The phone's drawer gives a small square that fits only one: there the button shows the account closest to running out, its logo the size of the icons next to it, the number a small badge on its corner, and a tap opens all of them.

## Hover and click

- Hover the button: the quota panel pops up. A small "Usage" title sits on top with a refresh button on its right; below it a block per account: a header with the logo, the name and the plan (muted), and any problem on the right ("Unavailable", "Stale"…); under it a line per window (5 hours, this week, and a per-model weekly limit like Fable once used): its name, a thin progress bar, how much is used and when it resets (4h45m, 5d8h). The bar is the agent's brand color, yellow from 70%, red from 90%.
- Click the button or the panel: details open, a card per account with its logo, each limit a line with its name, when it resets and the exact time, and how much is used, with a full-width bar underneath. ⌘K "Show usage" opens it too. Details open in a drawer on the right by default; the settings can make it a centered dialog.

Refreshed every 3 minutes (while the window is in front). Gerdr's backend caches it, so several open windows ask once. Accounts without plan limits (an API key, Bedrock) aren't shown.

It looks and works like "My panel". If you have "My panel", turn this off: it already includes this part.

Add-on features used: `g.slot("panel")`'s `icon` (drawing the logos and numbers), `iconHeight` (the button's height follows the rows) and `click` (opening details); `g.slot("overlay")` for the details; `g.usage()` to read the limits.

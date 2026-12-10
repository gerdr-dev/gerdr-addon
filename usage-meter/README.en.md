# Usage

A button in the leftmost column that always shows your Claude Code and Codex plan limits, no typing /usage in a conversation.

![Usage](screenshot.png)

## The button

One ring per account, stacked: Claude Code, Codex, then other agents with plan limits. The button grows with the rings: one account takes one slot, two or three make it taller. Each ring shows the window that runs out first (whichever of the 5-hour and weekly ones is more used), filled by the part used. Colors: the theme color under 70%, yellow from 70%, red from 90%. A gray empty ring means no data.

## Hover and click

- Hover the button: a table pops up. Its columns are "5 hours" and "This week" (named once at the top, with a refresh button top-left), one row per account, each cell a ring, how much is used and when it resets (4h45m, 5d8h). Per-model weekly limits (Fable, say), once used, are indented under their account.
- Click the button or the table: details open, a card per account listing every limit, when it resets and the exact time. ⌘K "Show usage" opens it too. Details open in a drawer on the right by default; the settings can make it a centered dialog.

Refreshed every 3 minutes (while the window is in front). Gerdr's backend caches it, so several open windows ask once. Accounts without plan limits (an API key, Bedrock) aren't shown.

It looks and works like "My panel". If you have "My panel", turn this off: it already includes this part.

Add-on features used: `g.slot("panel")`'s `icon` (drawing the rings), `iconHeight` (the button's height follows the rings) and `click` (opening details); `g.slot("overlay")` for the details; `g.usage()` to read the limits.

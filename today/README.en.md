# Today

One line in the sidebar: how many tasks agents finished today and what they cost. Click it for a 7-day bar chart.

![Today](screenshot.png)

- **Tasks**: a turn you sent that ended normally counts as one. Turns you interrupted or that failed don't count, nor do turns an agent started itself (coming back to report when a background task finished). Claude Code and Codex both count.
- **Cost**: the money Claude Code reports for each turn (the same as `/cost`: estimated at API prices, not your actual bill); Gerdr Agent only reports tokens, converted with the **Model prices** table in the settings (each line `model input output cache-read cache-write`, USD / million tokens, `*` as a wildcard). Models not in the table aren't counted, and the amount gets a `*`: hover to see which. Codex reports tokens but not money and isn't counted.
- Gerdr's backend records each turn once (`g.turns()`) and this add-on decides how to count, so every window and your phone show the same. A turn counts on the day it ended.

Add-on features used: `g.slot("sidebar")`, `g.turns()`, `g.on("turn")` and `g.settings` (the price table is a `text` setting). On an older Gerdr without `g.turns()` it falls back to its own count, `g.stats()`.

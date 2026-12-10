# Cache clock

While Claude Code's prompt cache is still warm, nothing shows. When it's about to expire, the time under the latest turn turns yellow with "Cache expires in N min" beside it; once expired it turns red with "Cache expired": the next message then re-reads the whole conversation at full price, and more slowly.

![About to expire](screenshot.png)

![Expired](screenshot-expired.png)

Only the latest turn of Claude Code conversations is marked (earlier turns' times have nothing to do with the cache).

## Settings

Change them in Settings → Add-ons → Installed → Cache clock → Settings:

- **Cache lifetime** (default 60 minutes): 60 for Claude Code on a subscription; 5 with an API key or once you're on extra usage.
- **Warn this early** (default 10 minutes): the yellow notice appears when this much time is left.

![Settings](screenshot-settings.png)

Settings are kept in Gerdr, the same on your computer and phone, and take effect at once.

## How accurate

It's an estimate: the cache counts from when the turn's **last request started**, while this uses the time the turn ended, so it over-counts by that last request's own duration (usually a few seconds to a minute or two).

Add-on features used: `g.turnStat` to decorate the line under each turn, `addon.json`'s `settings` + `g.settings.get`.

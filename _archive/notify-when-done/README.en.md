# Notify me when done

When a conversation you can't see (not on screen, or the window is in the background) finishes or waits for your approval, a system notification pops up. The conversation in front of you doesn't bother you.

Gerdr already marks these in the sidebar; this add-on is for when you've switched to another app and wait for an agent to call you.

Add-on features used: `g.on("turnEnd")` / `g.on("needsInput")`, `g.notify(…, { system: true })`.

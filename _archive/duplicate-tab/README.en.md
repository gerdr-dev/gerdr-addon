# Duplicate tab

`prefix+a` duplicates the current tab after it, `prefix+i` before it (like tmux's a / i). What's duplicated is the "desk": a new conversation in the same folder with the same agent; the conversation itself isn't copied.

![Duplicate tab](screenshot.png)

Add-on features used: `g.command` for the commands and shortcuts, `g.actions.duplicateTab`.

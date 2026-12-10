# Session titles: renamed every 5 messages

An example of deciding how conversations get their titles yourself. By default Gerdr names a conversation at the 1st and 3rd message of each context; with this installed it re-summarizes every 5 messages instead, with the agent in front of the title (`[claude] Fix the login page bug`).

Naming runs a small model once on the conversation's own account (haiku for claude), every 5 messages, so it costs little.

Add-on features used: `g.sessionTitle`, `ctx.summarize`.

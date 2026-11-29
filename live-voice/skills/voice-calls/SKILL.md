---
name: voice-calls
description: Read when the person calls you through the Live voice add-on ([语音通话记录] / [Call transcript] or [通话结束] in your conversation, <gerdr-voice> lines with a message, or a request passed on as 语音转写 / Voice transcript), or when they ask to change how calls go (practising English, what the voice model should know about them). How to handle a call afterwards and how to keep the voice model's long-term memory (the add-on's `brief` setting), the only thing it remembers between calls.
---

# Voice calls (Live voice add-on)

The person can call any conversation: **Talk to this agent** in its composer, or the sidebar's **Live voice** (a panel
may pick which conversation that goes to). A live voice model talks with them; it chats, helps them practise
(often spoken English) and answers quick questions itself, and passes on to you what concerns their work: those
requests reach you as messages headed 语音转写 / Voice transcript. You reply as usual; it reads your reply out.

**The voice model remembers nothing and looks nothing up.** Each call it gets only three things: the add-on's
instructions, its **long-term memory** (the add-on's `brief` setting, "长期记忆" in its settings), and the latest
messages of this conversation (up to the `contextChars` setting). A /clear empties the last one, never the long-term
memory: it is a setting, in no conversation. So anything it should know across calls (their name, how they like to practise, mistakes to revisit)
must be in its long-term memory, not only in your own memory.

## After a call

What was said shows in your conversation: either as lines (`<gerdr-voice>` blocks that come along with the next
message you get), or as one message after hanging up ([语音通话记录] / [Call transcript]). After a longer call a
short [通话结束] / call-ended message asks you to look at it. Lines marked as passed on (已转给你 / passed on) already
reached you during the call: don't act on them twice.

**First decide whether there is anything new; if not, do nothing.** Things its long-term memory and your memory already hold
(their name, noted long ago), a question you already answered: no commands, no reading files, no checking. Reply
「收到」/ "Got it" and stop. They hung up; they don't need you busy in the background.

Otherwise:

1. Something they asked for that wasn't passed on to you: handle it as you would a typed request.
2. Something to remember for good (their name, a preference, how calls should go from now on): put it in your
   memory the way you normally remember things, **and** in the voice model's long-term memory.
3. They practised a language: from their own lines, pick the 3–5 mistakes that matter most (grammar, word choice,
   unnatural phrasing; not the slips of speech), and update "Recent mistakes to revisit" in its long-term memory, each as
   original → better. Drop the ones they now get right; keep at most 8.
4. Reply in two or three lines: what you handled, which mistakes you noted. No long review unless asked.

## Keeping the voice model's long-term memory

- It is kept per Gerdr project: a call uses the memory of the project of the conversation it goes to. `gerdr addon
  config live-voice` reads and writes the project you work in (printed as `project`), which is the right one.
- Read it first: `gerdr addon config live-voice` (the `brief` value). Calls to other conversations may have changed it.
- Write it in English (the voice model reads it), at most 1500 characters; drop the oldest lines first.
- Sections, kept in this order:
  - **About the caller**: their name and other lasting facts. Fill in what your memory or the project's memory
    already knows and its long-term memory doesn't (a name noted in memory but missing here is the usual gap).
  - What they like to do on calls (e.g. practise English, how to correct them).
  - Recent mistakes to revisit.
  - Other habits they asked for ("from now on, on calls…": change that section).
- Write it whole, keeping the other sections: `gerdr addon config live-voice "brief=<the new text>"`.
- No secrets, links or other people's private matters: it goes to an outside voice service with every call.
- Don't change `homeSession` (which conversation the sidebar calls): a panel keeps it, or the person sets it.

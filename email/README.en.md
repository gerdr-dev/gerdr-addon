# Email

Turns **mail you receive** into Gerdr events that panels, conversations and other add-ons can subscribe to; replies go out from your mailbox and stay in the same thread. Agents can also send new mail with it (with attachments).

You can add **several mailboxes** (work, personal…), each with a connection of its own. As when adding an account to the Mac's Mail, each needs only the **address and password**; the server is found from the address:

| Mailbox | How it's recognized | Password to use |
|---|---|---|
| Gmail, Google Workspace | Address / MX record | An app password: generate it at [apppasswords](https://myaccount.google.com/apppasswords) once 2-step verification is on; IMAP must be on in Gmail's settings |
| Feishu Mail, Lark Mail | MX record (`feishu.cn` / `larksuite.com`) | A third-party client password: Feishu Mail → Settings → Third-party email clients, generated after turning on IMAP/SMTP (your admin must allow it) |
| Alibaba Mail (Wanwang) | MX record (`mxhichina.com`) | Your sign-in password; the third-party client password if you turned that on |
| Tencent Exmail, QQ, 163 / 126, NetEase Enterprise | Address / MX record | A client password / authorization code |
| iCloud, Yahoo, Zoho | Address / MX record | An app-specific password |
| Others (your own domain) | Mozilla autoconfig, then `imap.<domain>` | The mailbox password |

When none of these work, fill in the IMAP / SMTP servers (`host:port`) under that mailbox's "Advanced". Outlook / Microsoft 365 no longer allow password sign-in over IMAP and aren't supported for now.

Needs Node 18+, with `node` on the PATH of the login shell Gerdr uses; no npm packages.

## Receiving

One IMAP connection sits on the inbox (push within seconds when the server supports IDLE; otherwise a look every minute).

- Only **new** mail: the first connection counts from that moment and doesn't dig through the whole inbox; mail that came while Gerdr was closed is caught up at the next start (the latest 30 at most).
- Mail isn't marked as read.
- Newsletters, bulk mail and auto-replies (with an unsubscribe link, a mailing list, `Auto-Submitted`) are skipped by default; the settings can turn that off.
- **Fill in "Only from these people" for every mailbox**: anyone can mail you, and the content is handed to agents.
- Each mailbox can be paused on its own; the settings page shows whether each is connected and why not.

## Each project takes only its own mailbox

An event's key starts with **the receiving address** (`work@a.com/<thread>`), so a subscriber can take one mailbox by filtering on the key: in a personal project's panel triggers, give the "Email" row the key `me@gmail.com/*`, in a work project `work@a.com/*`; in a conversation, `gerdr event watch 'email/mail' --key 'me@gmail.com/*'`.

## Events emitted

| source/kind | When | key |
|---|---|---|
| `email/mail` | A new mail in a mailbox's inbox (or the folder set for it) | `<receiving address>/<Message-ID of the thread's first mail>`: replies back and forth in one thread share the key |

`text` is "subject + newly written body + attachment paths"; quoted history (`On … wrote:`, `在 … 写道：`, `-----原始邮件-----`) is cut off into `data.quoted`. `data` also has `account` (the receiving mailbox) / `from` / `fromName` / `to` / `cc` / `subject` / `messageId` / `files` (attachments downloaded to this computer) / `context` (the thread's last few mails, your replies included). Gmail events carry a `url` that opens the mail.

## Replying and sending

Events carry a reply address: `reply: {kind: "email.send", data: {from, to, subject: "Re: …", inReplyTo, references}}`, where `from` is the receiving mailbox, so the reply goes out from it. A panel replies with `ctx.events.reply(event, text)`; the reply carries `In-Reply-To` / `References` and sits under the original in the other side's mail client.

To send a new mail, emit an `email.send` event (with the add-on installed, agents get an `email` skill explaining how):

```sh
gerdr event emit '{"source":"agent","kind":"email.send","data":{"from":"me@gmail.com","to":"a@b.com","subject":"Weekly report","text":"See attached","attachments":["/path/report.pdf"]}}'
```

`data` fields: `from` (which mailbox to send from; may be left out with one mailbox, with several the first is used), `to` (required, a string or an array), `cc`, `bcc`, `subject`, `text`, `html` (optional; with it an HTML version is sent too), `attachments` (local file paths, 25MB in total at most; `files` works too), `inReplyTo` / `references` (for replies). A copy of what's sent goes into "Sent" by default (Gmail and iCloud save it themselves, so it isn't added twice).

When sending fails, the add-on's status (Settings → Add-ons → Installed) shows why; the log is at `~/.gerdr/logs/addons/email.log`.

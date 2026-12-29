# 邮件

把**收到的邮件**变成 Gerdr 事件，面板、会话、别的插件都能订阅；回复从你的邮箱发出，留在同一个邮件线程里。agent 也能用它发新邮件（带附件）。

可以加**多个邮箱**（工作、个人…），每个一条独立的连接。和 Mac「邮件」加账户一样，每个只要**邮箱地址和密码**，服务器按地址自动找：

| 邮箱 | 怎么认出来 | 密码填什么 |
|---|---|---|
| Gmail、Google Workspace | 地址 / MX 记录 | 应用专用密码：Google 账号开两步验证后在 [apppasswords](https://myaccount.google.com/apppasswords) 生成；Gmail 设置里 IMAP 要开着 |
| 飞书邮箱、Lark Mail | MX 记录（`feishu.cn` / `larksuite.com`） | 第三方客户端专用密码：飞书邮箱 → 设置 → 第三方邮件客户端，开 IMAP/SMTP 后生成（管理员要允许） |
| 阿里企业邮（万网） | MX 记录（`mxhichina.com`） | 登录密码；开了「三方客户端安全密码」就填那个 |
| 腾讯企业邮、QQ、163 / 126、网易企业邮 | 地址 / MX 记录 | 客户端专用密码 / 授权码 |
| iCloud、Yahoo、Zoho | 地址 / MX 记录 | App 专用密码 |
| 其它（自己的域名） | Mozilla autoconfig，再不行试 `imap.<域名>` | 邮箱密码 |

都认不出来时，在那个邮箱的「高级」里填 IMAP / SMTP 服务器（`主机:端口`）。Outlook / Microsoft 365 已经不让用密码登录 IMAP，暂不支持。

需要 Node 18 以上，在 Gerdr 用的登录 shell 的 PATH 里能找到 `node`；不依赖 npm 包。

## 怎么收

一条 IMAP 连接挂在收件箱上（服务器支持 IDLE 就是推送，几秒内到；不支持就每分钟看一次）。

- 只看**新来的**：第一次连上从那一刻算起，不会把整个收件箱翻出来；Gerdr 关着时来的信，下次启动补上（一次最多补最新的 30 封）。
- 不会把邮件标成已读。
- 默认跳过订阅、群发和自动回复（有退订链接、邮件列表、`Auto-Submitted` 的），设置里能关。
- **强烈建议给每个邮箱填「只收这些人的邮件」**：谁都能给你发邮件，内容会交给 agent。
- 每个邮箱能单独暂停，设置页里看得到各自连上了没有、为什么没连上。

## 每个项目只收自己的邮箱

事件的 key 以**收信的邮箱地址**开头（`work@a.com/<线程>`），所以订阅方按 key 过滤就能只要一个邮箱：
个人项目的面板触发器里，「邮件」那一行的 key 填 `me@gmail.com/*`，工作项目填 `work@a.com/*`；
会话里是 `gerdr event watch 'email/mail' --key 'me@gmail.com/*'`。

## 发出的事件

| source/kind | 什么时候 | key |
|---|---|---|
| `email/mail` | 某个邮箱的收件箱（或它设置的文件夹）来了一封新邮件 | `<收信的邮箱>/<线程第一封的 Message-ID>`：同一个线程里的往来回复是同一个 key |

`text` 是「主题 + 新写的正文 + 附件路径」，引用的历史邮件（`On … wrote:`、`在 … 写道：`、`-----原始邮件-----`）切掉放进 `data.quoted`。
`data` 里还有 `account`（收信的邮箱）/ `from` / `fromName` / `to` / `cc` / `subject` / `messageId` / `files`（下到本机的附件）/
`context`（这个线程里最近几封，包括你发出的回信）。Gmail 的事件带 `url`，点开就是那封邮件。

## 回复和发信

事件里带着回复地址：`reply: {kind: "email.send", data: {from, to, subject: "Re: …", inReplyTo, references}}`，`from` 是收信的那个邮箱，回信就从它发出。
面板用 `ctx.events.reply(event, text)` 回，回信带 `In-Reply-To` / `References`，在对方的邮件客户端里接在原邮件下面。

发一封新邮件，发一个 `email.send` 事件就行（插件装了之后，agent 有一个 `email` skill 讲怎么发）：

```sh
gerdr event emit '{"source":"agent","kind":"email.send","data":{"from":"me@gmail.com","to":"a@b.com","subject":"周报","text":"见附件","attachments":["/path/report.pdf"]}}'
```

`data` 的字段：`from`（从哪个邮箱发；只加了一个时可以不写，加了多个不写就用第一个）、`to`（必填，字符串或数组）、`cc`、`bcc`、`subject`、`text`、`html`（可选，有它就同时发 HTML 版）、
`attachments`（本机文件路径，合计 25MB 以内；写成 `files` 也行）、`inReplyTo` / `references`（回复用）。
发出去的邮件默认存一份进「已发送」（Gmail、iCloud 自己会存，不重复放）。

发不出去时，插件状态（设置 → 扩展 → 已安装）显示原因；日志在 `~/.gerdr/logs/addons/email.log`。

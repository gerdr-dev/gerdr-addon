/// <reference path="../gerdr.d.ts" />
// The UI half only draws the settings (the work is all in service.mjs): the mailboxes as a list with their own
// connection status, a form to add / edit one, then the shared switches. The list is stored in the `accounts` setting
// (JSON), so the generated form — shown while this add-on is off — still holds it, and `gerdr addon config` can set it.

type Account = {
  email: string;
  password: string;
  name?: string;
  allow?: string;
  folder?: string;
  imapServer?: string;
  smtpServer?: string;
  username?: string;
  off?: boolean;
};
type Status = { email: string; state: "ok" | "error" | "connecting" | "off"; text: string; label?: string };

function parse(v: unknown): Account[] {
  try {
    const l = typeof v === "string" ? (v.trim() ? JSON.parse(v) : []) : v;
    return Array.isArray(l) ? l.filter((a) => a && typeof a.email === "string") : [];
  } catch {
    return [];
  }
}

export default defineAddon({
  setup(g) {
    const zh = g.locale() === "zh";
    const t = (z: string, e: string) => (zh ? z : e);
    const { useState, useEffect } = g.React;

    let statuses: Status[] = [];
    const subs = new Set<() => void>();
    const offMsg = g.service.on("message", (d: any) => {
      if (d?.type !== "accounts") return;
      statuses = d.list ?? [];
      subs.forEach((f) => f());
    });

    const input = "h-8 w-full rounded-md border bg-background px-2 text-[13px] outline-none focus:ring-1 focus:ring-ring";

    function Row({ label, hint, children }: { label: string; hint?: string; children: any }) {
      return (
        <label className="block space-y-1">
          <span className="text-[12px] font-medium">{label}</span>
          {children}
          {hint && <span className="block text-[11px] text-muted-foreground">{hint}</span>}
        </label>
      );
    }

    function Editor({ init, taken, onSave, onCancel }: { init: Account; taken: string[]; onSave: (a: Account) => void; onCancel: () => void }) {
      const [a, setA] = useState<Account>(init);
      const [show, setShow] = useState(false);
      const [adv, setAdv] = useState(Boolean(init.folder || init.imapServer || init.smtpServer || init.username));
      const up = (k: keyof Account) => (e: any) => setA({ ...a, [k]: e.target.value });
      const email = a.email.trim();
      const bad = !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)
        ? t("填一个邮箱地址", "Enter an email address")
        : taken.includes(email.toLowerCase())
          ? t("这个邮箱已经加过了", "Already added")
          : !a.password
            ? t("填密码", "Enter the password")
            : "";
      return (
        <div className="space-y-2.5 rounded-lg border bg-muted/30 p-3">
          <Row label={t("邮箱地址", "Email address")} hint={t("服务器按地址自动找（Gmail、飞书、企业邮、QQ、163…）", "Servers are found from it (Gmail, Feishu, business mail…)")}>
            <input className={input} value={a.email} onChange={up("email")} placeholder="you@example.com" autoFocus />
          </Row>
          <Row
            label={t("密码", "Password")}
            hint={t(
              "大多是客户端专用密码：Gmail 的应用专用密码（myaccount.google.com/apppasswords）、飞书邮箱的「第三方客户端专用密码」、QQ / 163 的授权码",
              "Usually an app password: Gmail's (myaccount.google.com/apppasswords), Feishu / Lark Mail's client password, QQ / 163's authorization code",
            )}
          >
            <div className="flex gap-1.5">
              <input className={input} type={show ? "text" : "password"} value={a.password} onChange={up("password")} autoComplete="new-password" />
              <g.ui.Button variant="ghost" size="icon-sm" onClick={() => setShow(!show)} title={t("显示", "Show")}>
                {show ? <g.icons.EyeOff className="size-4" /> : <g.icons.Eye className="size-4" />}
              </g.ui.Button>
            </div>
          </Row>
          <Row label={t("发件人名字", "Sender name")} hint={t("回信时对方看到的名字，空着就只显示地址", "The name on your replies; empty: just the address")}>
            <input className={input} value={a.name ?? ""} onChange={up("name")} />
          </Row>
          <Row
            label={t("只收这些人的邮件", "Only mail from")}
            hint={t("地址或 @域名，逗号分隔；空着 = 谁的都收。邮件会交给 agent，建议填上", "Addresses or @domains, comma separated; empty = everyone. Mail reaches agents: set it if you can")}
          >
            <input className={input} value={a.allow ?? ""} onChange={up("allow")} placeholder="boss@a.com, @mycompany.com" />
          </Row>
          <button type="button" className="flex items-center gap-1 text-[12px] text-muted-foreground hover:text-foreground" onClick={() => setAdv(!adv)}>
            {adv ? <g.icons.ChevronDown className="size-3.5" /> : <g.icons.ChevronRight className="size-3.5" />}
            {t("高级：文件夹、服务器", "Advanced: folder, servers")}
          </button>
          {adv && (
            <div className="space-y-2.5 border-l-2 border-border pl-2.5">
              <Row label={t("收哪个文件夹", "Folder")} hint={t("默认收件箱；可以填一个过滤规则归进去的文件夹", "The inbox by default; or a folder your filters sort mail into")}>
                <input className={input} value={a.folder ?? ""} onChange={up("folder")} placeholder="INBOX" />
              </Row>
              <Row label={t("IMAP 服务器", "IMAP server")} hint={t("主机:端口，空着 = 自动识别。993 是 SSL，其它端口用 STARTTLS", "host:port, empty = automatic. 993 is SSL, other ports STARTTLS")}>
                <input className={input} value={a.imapServer ?? ""} onChange={up("imapServer")} placeholder="imap.example.com:993" />
              </Row>
              <Row label={t("SMTP 服务器", "SMTP server")} hint={t("主机:端口，空着 = 自动识别。465 是 SSL，其它端口用 STARTTLS", "host:port, empty = automatic. 465 is SSL, other ports STARTTLS")}>
                <input className={input} value={a.smtpServer ?? ""} onChange={up("smtpServer")} placeholder="smtp.example.com:465" />
              </Row>
              <Row label={t("登录用户名", "Sign-in name")} hint={t("空着 = 用邮箱地址登录", "Empty = the email address")}>
                <input className={input} value={a.username ?? ""} onChange={up("username")} />
              </Row>
            </div>
          )}
          <div className="flex items-center gap-2 pt-1">
            <g.ui.Button size="sm" disabled={Boolean(bad)} onClick={() => onSave({ ...a, email })}>
              {t("保存", "Save")}
            </g.ui.Button>
            <g.ui.Button size="sm" variant="ghost" onClick={onCancel}>
              {t("取消", "Cancel")}
            </g.ui.Button>
            {bad && a.email && <span className="text-[12px] text-muted-foreground">{bad}</span>}
          </div>
        </div>
      );
    }

    function Accounts({ values, set }: { values: Record<string, unknown>; set: (k: string, v: unknown) => Promise<void> }) {
      const list = parse(values.accounts);
      const [, tick] = useState(0);
      const [editing, setEditing] = useState<number | "new" | null>(list.length ? null : "new");
      const [removing, setRemoving] = useState<number | null>(null);
      useEffect(() => {
        const f = () => tick((n: number) => n + 1);
        subs.add(f);
        g.service.send({ type: "accounts?" }).catch(() => {});
        return () => void subs.delete(f);
      }, []);
      const save = (l: Account[]) => set("accounts", JSON.stringify(l));
      const st = (a: Account) => statuses.find((s) => s.email.toLowerCase() === a.email.toLowerCase());
      const taken = (skip: number) => list.filter((_, i) => i !== skip).map((a) => a.email.toLowerCase());

      return (
        <div className="space-y-2">
          <div className="text-[13px] font-medium">{t("邮箱", "Mailboxes")}</div>
          {list.map((a, i) =>
            editing === i ? (
              <Editor
                key={a.email}
                init={a}
                taken={taken(i)}
                onSave={(n) => (save(list.map((x, j) => (j === i ? n : x))), setEditing(null))}
                onCancel={() => setEditing(null)}
              />
            ) : (
              <div key={a.email} className="flex items-center gap-2.5 rounded-lg border px-3 py-2">
                <span
                  className={
                    "size-2 shrink-0 rounded-full " +
                    (a.off ? "bg-muted-foreground/40" : st(a)?.state === "ok" ? "bg-ok" : st(a)?.state === "error" ? "bg-bad" : "bg-warn")
                  }
                />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px]">
                    {a.email}
                    {a.name ? <span className="text-muted-foreground"> · {a.name}</span> : null}
                  </div>
                  <div className={"text-[11px] " + (st(a)?.state === "error" && !a.off ? "text-bad" : "text-muted-foreground")}>
                    {a.off ? t("已暂停", "Paused") : st(a)?.text || t("等后台进程…", "Waiting for the service…")}
                  </div>
                </div>
                <g.ui.Switch checked={!a.off} onCheckedChange={(on) => save(list.map((x, j) => (j === i ? { ...x, off: !on } : x)))} />
                <g.ui.Button variant="ghost" size="icon-sm" title={t("编辑", "Edit")} onClick={() => setEditing(i)}>
                  <g.icons.Pencil className="size-3.5" />
                </g.ui.Button>
                {/* Confirmed in a popover by the button, not the system dialog, which looks foreign in the window */}
                <g.ui.Popover open={removing === i} onOpenChange={(o) => setRemoving(o ? i : null)}>
                  <g.ui.PopoverTrigger asChild>
                    <g.ui.Button variant="ghost" size="icon-sm" title={t("删除", "Remove")}>
                      <g.icons.Trash2 className="size-3.5" />
                    </g.ui.Button>
                  </g.ui.PopoverTrigger>
                  <g.ui.PopoverContent side="bottom" align="end" className="w-64 space-y-2.5 p-3">
                    <p className="text-[13px]">{t(`删除 ${a.email}？`, `Remove ${a.email}?`)}</p>
                    <p className="text-[11px] text-muted-foreground">{t("不再收这个邮箱的邮件，密码也一起删掉。", "Its mail stops coming in, and its password is removed.")}</p>
                    <div className="flex justify-end gap-2">
                      <g.ui.Button size="sm" variant="ghost" onClick={() => setRemoving(null)}>
                        {t("取消", "Cancel")}
                      </g.ui.Button>
                      <g.ui.Button size="sm" variant="destructive" onClick={() => (setRemoving(null), save(list.filter((_, j) => j !== i)))}>
                        {t("删除", "Remove")}
                      </g.ui.Button>
                    </div>
                  </g.ui.PopoverContent>
                </g.ui.Popover>
              </div>
            ),
          )}
          {editing === "new" ? (
            <Editor
              init={{ email: "", password: "" }}
              taken={taken(-1)}
              onSave={(n) => (save([...list, n]), setEditing(null))}
              onCancel={() => setEditing(null)}
            />
          ) : (
            <g.ui.Button variant="outline" size="sm" onClick={() => setEditing("new")}>
              <g.icons.Plus className="size-3.5" />
              {t("添加邮箱", "Add a mailbox")}
            </g.ui.Button>
          )}
          {list.length > 1 && (
            <p className="text-[11px] text-muted-foreground">
              {t(
                "每封邮件事件的 key 以收信邮箱开头（work@a.com/…）：某个项目只要一个邮箱时，在那个项目的面板触发器里把「邮件」的 key 填成 work@a.com/*。回信从收信的那个邮箱发出。",
                "Every mail event's key starts with the mailbox it came to (work@a.com/…): for a project that wants one mailbox only, set the Email trigger's key to work@a.com/* in that project's panel. Replies go out from the mailbox the mail came to.",
              )}
            </p>
          )}
        </div>
      );
    }

    const offSlot = g.slot("settings", ({ Field, values, set }) => (
      <div className="space-y-4">
        <Accounts values={values} set={set} />
        <div className="space-y-2.5">
          <Field name="skipBulk" />
          <Field name="maxFileMB" />
          <Field name="saveSent" />
        </div>
      </div>
    ));

    return () => {
      offSlot();
      offMsg();
    };
  },
});

/// <reference path="../gerdr.d.ts" />
// The Claude Code / Codex quotas, one rail button: its icon is a ring per account (the window that runs out first),
// hovering it shows a table of every account's 5-hour window and week, clicking it opens the details (every quota and
// when it resets). Laid out like the "我的面板" add-on (today + quotas + SubHub), so the two look and behave alike.
//
// The button is as tall as its rings: one account (only Claude Code) keeps one rail cell, two make it 56px, three
// 76px (two cells). Gerdr gives the icon that height through iconHeight; when the number of accounts changes the panel
// is registered again with the new one. Gerdr before iconHeight: tallIcon, two cells for two or more.
//
// Asked every 3 minutes while the window is visible (the icon is always in sight); the backend caches, so several
// windows ask only once.

const POLL = 3 * 60_000;
const RING = 16; // the size of the rail's other icons
const GAP = 4;

// The short window first, then the week; a per-model quota (本周 · Fable) at 0% goes last
function pickLimits(limits: UsageLimit[]) {
  const rank = (l: UsageLimit) => (l.percent === 0 && /·/.test(l.label) ? 2 : 0) + ((l.windowMins ?? 0) > 24 * 60 ? 1 : 0);
  const main = limits.filter((l) => !/·/.test(l.label));
  return [...(main.length ? main : limits)].sort((a, b) => rank(a) - rank(b)).slice(0, 2);
}

/** Per-model quotas (本周 · Fable) that have been used: each gets a row of its own under the agent. */
function modelLimits(limits: UsageLimit[]) {
  if (!limits.some((l) => !/·/.test(l.label))) return [];
  return limits.filter((l) => /·/.test(l.label) && l.percent > 0);
}

const tone = (p: number) => (p >= 90 ? "bad" : p >= 70 ? "warn" : "brand");
const isShort = (l: UsageLimit) => (l.windowMins ?? 0) <= 24 * 60;
/** Claude Code, then Codex, then the rest in the order the backend gave. */
const rank = (u: UsageInfo) => (u.agent === "claude" ? 0 : u.agent === "codex" ? 1 : 2);

/** The icon box's height on the rail for n rings stacked: one ring keeps the one-cell box (20), more get theirs. */
const iconHeight = (n: number) => (n <= 1 ? 20 : n * (RING + GAP) + 12);

export default defineAddon({
  setup(g) {
    // The interface's language (fixed while the page lives: Gerdr reloads on a change)
    const zh = g.locale() === "zh";
    const T = (a: string, b: string) => (zh ? a : b);
    const { React, ui, icons } = g;
    const { useState, useEffect } = React;

    // ---- one store the icon, the table and the details read; subscribers re-render on change ----

    const subs = new Set<() => void>();
    const changed = () => subs.forEach((f) => f());
    function useStore() {
      const [, rerender] = useState(0);
      useEffect(() => {
        const f = () => rerender((n) => n + 1);
        subs.add(f);
        return () => {
          subs.delete(f);
        };
      }, []);
    }

    let usage: UsageInfo[] | null = null;
    let loading = false;
    async function load(force?: boolean) {
      loading = true;
      changed();
      try {
        usage = await g.usage(force);
      } catch {
        // keep the last one
      } finally {
        loading = false;
        changed();
        relayout();
      }
    }
    /** The accounts shown: with quotas, or with an error to show; Claude Code first. */
    const shown = () => (usage ?? []).filter((u) => u.data?.limits.length || u.error).sort((a, b) => rank(a) - rank(b));

    const visible = () => document.visibilityState === "visible";
    const poll = setInterval(() => visible() && load(), POLL);
    const onVis = () => visible() && load();
    document.addEventListener("visibilitychange", onVis);

    // ---- formatting ----

    const pct = (n: number) => `${Math.round(n)}%`;
    const hm = (d: Date) => `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    /** "4h47m", "5d8h", "12m": short enough to sit after the percent. */
    function soon(secs: number) {
      const m = Math.max(1, Math.round(secs / 60));
      if (m < 60) return `${m}m`;
      if (m < 24 * 60) return `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}`;
      const h = Math.floor((m % 1440) / 60);
      return `${Math.floor(m / 1440)}d${h ? `${h}h` : ""}`;
    }
    /** The same with spaces, for the details. */
    function left(secs: number) {
      const m = Math.max(1, Math.round(secs / 60));
      if (m < 60) return `${m}m`;
      if (m < 24 * 60) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
      const h = Math.floor((m % 1440) / 60);
      return `${Math.floor(m / 1440)}d${h ? ` ${h}h` : ""}`;
    }
    function ago(ms: number) {
      const m = Math.floor(ms / 60_000);
      if (!zh) return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`;
      return m < 1 ? "刚刚" : m < 60 ? `${m} 分钟前` : m < 48 * 60 ? `${Math.floor(m / 60)} 小时前` : `${Math.floor(m / 1440)} 天前`;
    }
    // Adapter errors come as a JSON-RPC error object; the readable part is data.error
    function readable(error: string) {
      try {
        const e = JSON.parse(error);
        return String(e?.data?.error || e?.message || error);
      } catch {
        return error;
      }
    }
    const agentName = (u: UsageInfo) => (u.agent === "claude" ? "Claude" : u.agent === "codex" ? "Codex" : u.name);

    // ---- the icon: a ring per account, the fuller of its two windows ----

    /** How full the window that runs out first is, or undefined without data (an empty grey ring). */
    function fullest(u: UsageInfo) {
      const ls = pickLimits(u.data?.limits ?? []);
      return ls.length ? Math.max(...ls.map((l) => l.percent)) : undefined;
    }

    // Laid out to draw them biggest in the box Gerdr gives: stacked on the rail (its box is as tall as they need),
    // in a row or a grid in the phone's small boxes. Reading order Claude Code, Codex, then the rest
    function Rings({ width, height }: { width: number; height: number }) {
      useStore();
      const list = shown();
      const vals = list.length ? list.map(fullest) : [undefined];
      const n = vals.length;
      // every grid from one row to one column; the one with the biggest rings wins
      let best = { d: 0, cols: 1, rows: n };
      for (let cols = 1; cols <= n; cols++) {
        const rows = Math.ceil(n / cols);
        const d = Math.min((width - GAP * (cols - 1)) / cols, (height - GAP * (rows - 1)) / rows, RING);
        if (d > best.d) best = { d, cols, rows };
      }
      const { d, cols, rows } = best;
      const x0 = (width - (d * cols + GAP * (cols - 1))) / 2 + d / 2;
      const y0 = (height - (d * rows + GAP * (rows - 1))) / 2 + d / 2;
      const sw = d >= 14 ? 2.25 : d >= 9 ? 2 : 1.5;
      const r = (d - sw) / 2;
      const c = 2 * Math.PI * r;
      return (
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} fill="none">
          {vals.map((v, i) => {
            // the last row centred when it isn't full (two over one)
            const row = Math.floor(i / cols);
            const inRow = row === rows - 1 ? n - row * cols : cols;
            const cx = x0 + (i % cols) * (d + GAP) + ((cols - inRow) * (d + GAP)) / 2;
            const cy = y0 + row * (d + GAP);
            return (
              <g key={i}>
                <circle cx={cx} cy={cy} r={r} strokeWidth={sw} className="stroke-muted-foreground/30" />
                {v != null && v > 0 && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={r}
                    strokeWidth={sw}
                    strokeLinecap="round"
                    strokeDasharray={`${(c * Math.min(100, Math.max(4, v))) / 100} ${c}`}
                    transform={`rotate(-90 ${cx} ${cy})`}
                    className={`stroke-${tone(v)}`}
                  />
                )}
              </g>
            );
          })}
        </svg>
      );
    }

    // ---- pieces ----

    /** How full a window is, as a ring filled with what's used (brand / warn ≥70 / bad ≥90). */
    function Ring({ used, size = 14 }: { used: number; size?: number }) {
      const sw = size >= 18 ? 2.25 : 2;
      const r = (size - sw) / 2;
      const c = 2 * Math.PI * r;
      const v = Math.min(100, Math.max(0, used));
      return (
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} fill="none" className="shrink-0">
          <circle cx={size / 2} cy={size / 2} r={r} strokeWidth={sw} className="stroke-muted-foreground/25" />
          {v > 0 && (
            <circle
              cx={size / 2}
              cy={size / 2}
              r={r}
              strokeWidth={sw}
              strokeLinecap="round"
              strokeDasharray={`${(c * Math.max(3, v)) / 100} ${c}`}
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
              className={`stroke-${tone(v)}`}
            />
          )}
        </svg>
      );
    }

    // ---- the panel: a table, one row per account and a column per window (5 小时, 本周), the column names written
    // once at the top with the refresh button; a per-model week (Fable) hangs under its account ----

    const grid = "grid grid-cols-[4rem_1fr_1fr] items-center gap-x-1.5";

    /** One window in the table: ring, percent used, when it resets (muted). */
    function Cell({ value, secs, title }: { value: number; secs?: number; title: string }) {
      return (
        <span className="flex min-w-0 items-center gap-1" title={title}>
          <Ring used={value} size={12} />
          <span className="min-w-[35px] shrink-0 tabular-nums">{pct(value)}</span>
          {secs != null && <span className="truncate text-[10px] text-muted-foreground/70 tabular-nums">{soon(secs)}</span>}
        </span>
      );
    }
    const none = <span className="text-muted-foreground/40">–</span>;

    /** A row: the name column and two window columns (or one note across both). */
    function Row({ name, sub, nameTone, a, b, note }: { name: string; sub?: boolean; nameTone?: string; a?: any; b?: any; note?: string }) {
      return (
        <div className={ui.cn(grid, "py-[3px]")}>
          <span className={ui.cn("truncate", sub ? "pl-2.5 text-[11px] text-muted-foreground" : (nameTone ?? ""))} title={name}>
            {name}
          </span>
          {note ? (
            <span className="col-span-2 truncate text-warn">{note}</span>
          ) : (
            <>
              {a ?? none}
              {b ?? none}
            </>
          )}
        </div>
      );
    }

    function Panel() {
      useStore();
      const list = shown();
      const now = Date.now();
      const cell = (l?: UsageLimit) =>
        l && (
          <Cell
            value={l.percent}
            secs={l.resetsAt ? (l.resetsAt - now) / 1000 : undefined}
            title={T(`${l.label} 用了 ${pct(l.percent)}${l.resetsAt ? ` · ${hm(new Date(l.resetsAt))} 重置` : ""}`, `${l.label}: ${pct(l.percent)} used${l.resetsAt ? ` · resets ${hm(new Date(l.resetsAt))}` : ""}`)}
          />
        );
      return (
        <div className="px-1.5">
          {/* The column names, once; the refresh button sits in the name column */}
          <div className={ui.cn(grid, "px-2 text-[10px] text-muted-foreground/70")}>
            <button
              type="button"
              title={T("刷新", "Refresh")}
              disabled={loading}
              onClick={() => load(true)}
              className="-ml-1 w-fit rounded-sm p-1 hover:bg-accent hover:text-foreground disabled:opacity-60"
            >
              <icons.RefreshCw className={ui.cn("size-3", loading && "animate-spin")} />
            </button>
            <span>{T("5 小时", "5 hours")}</span>
            <span>{T("本周", "Week")}</span>
          </div>
          {/* The whole table is one button, so the hover shows what a click opens */}
          <button
            type="button"
            className="block w-full rounded-md px-2 py-1 text-left text-[12px] hover:bg-accent/60"
            title={T("看全部额度和重置时间", "See all quotas and reset times")}
            onClick={() => openDetails()}
          >
            {!list.length && <Row name={T("额度", "Quota")} note={usage ? T("没有套餐额度", "No plan quota") : T("加载中…", "Loading…")} />}
            {list.map((u) => {
              const limits = u.data?.limits ?? [];
              const main = pickLimits(limits);
              return (
                <React.Fragment key={u.agent}>
                  <Row
                    name={agentName(u)}
                    a={cell(main.find(isShort))}
                    b={cell(main.find((l) => !isShort(l)))}
                    note={limits.length === 0 ? T("拿不到", "Unavailable") : undefined}
                    nameTone={u.error ? "text-warn" : undefined}
                  />
                  {modelLimits(limits).map((l) => (
                    <React.Fragment key={l.kind + l.label}>
                      <Row name={l.label.split(/\s*·\s*/)[1] ?? l.label} sub a={isShort(l) ? cell(l) : <span />} b={isShort(l) ? <span /> : cell(l)} />
                    </React.Fragment>
                  ))}
                </React.Fragment>
              );
            })}
          </button>
        </div>
      );
    }

    // ---- details: a card per account with every quota; the open flag lives out here so the command can flip it ----

    let detailsOpen = false;
    const setDetailsOpen = (v: boolean) => {
      detailsOpen = v;
      changed();
    };
    function openDetails() {
      setDetailsOpen(true);
    }

    /** One window in the details: its name and when it resets on the left, percent used and the ring on the right. */
    function Window({ label, value, reset }: { label: string; value: number; reset?: string }) {
      return (
        <div className="flex items-center gap-2.5">
          <div className="min-w-0 flex-1 leading-snug">
            <div className="truncate text-muted-foreground">{label}</div>
            {reset && <div className="truncate text-[11px] text-muted-foreground tabular-nums">{reset}</div>}
          </div>
          <span className="shrink-0 tabular-nums">{pct(value)}</span>
          <Ring used={value} size={18} />
        </div>
      );
    }

    function AgentCard({ u }: { u: UsageInfo }) {
      const now = Date.now();
      return (
        <div className="rounded-lg border px-3.5 py-3">
          <div className="flex items-center gap-2">
            <span className="font-medium">{agentName(u)}</span>
            {u.data?.plan && <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{u.data.plan}</span>}
            {u.error && (
              <span className="ml-auto truncate text-[11px] text-warn" title={readable(u.error)}>
                {u.data ? T("没刷新上", "Refresh failed") : T("拿不到", "Unavailable")}
              </span>
            )}
          </div>
          {u.error && !u.data && <div className="mt-1 text-[11px] break-all text-muted-foreground">{readable(u.error)}</div>}
          {!u.error && !u.data?.limits.length && (
            <div className="mt-1 text-[11px] text-muted-foreground">{T("这次没返回额度（用 API key / 中转登录时一直这样），点下面的刷新再问一次", "No quota came back this time (always so when signed in with an API key or a proxy): refresh below to ask again")}</div>
          )}
          <div className="mt-2.5 space-y-2.5">
            {(u.data?.limits ?? []).map((l) => {
              const ms = l.resetsAt ?? 0;
              const reset = ms
                ? ms <= now
                  ? T(`${hm(new Date(ms))} 重置`, `Reset at ${hm(new Date(ms))}`)
                  : T(`${left((ms - now) / 1000)} 后重置 · ${hm(new Date(ms))}`, `Resets in ${left((ms - now) / 1000)} · ${hm(new Date(ms))}`)
                : undefined;
              return (
                <React.Fragment key={l.kind + l.label}>
                  <Window label={l.label} value={l.percent} reset={reset} />
                </React.Fragment>
              );
            })}
          </div>
          {u.at && <div className="mt-2 text-[10px] text-muted-foreground">{T(`${ago(Date.now() - u.at)}更新 · 每 3 分钟自动刷新`, `Updated ${ago(Date.now() - u.at)} · refreshes every 3 min`)}</div>}
        </div>
      );
    }

    function Details() {
      useStore();
      const [, tick] = useState(0);
      useEffect(() => {
        if (!detailsOpen) return;
        const t = setInterval(() => tick((n) => n + 1), 30_000); // countdowns move while it's open
        return () => clearInterval(t);
      }, [detailsOpen]);
      const drawer = g.settings.get<string>("view") !== "dialog";
      const P = drawer
        ? { Root: ui.Sheet, Content: ui.SheetContent, Header: ui.SheetHeader, Title: ui.SheetTitle, Description: ui.SheetDescription, Footer: ui.SheetFooter }
        : {
            Root: ui.Dialog,
            Content: ui.DialogContent,
            Header: ui.DialogHeader,
            Title: ui.DialogTitle,
            Description: ui.DialogDescription,
            Footer: ui.DialogFooter,
          };
      const list = (usage ?? []).filter((u) => u.data || u.error).sort((a, b) => rank(a) - rank(b));
      return (
        <P.Root open={detailsOpen} onOpenChange={setDetailsOpen}>
          <P.Content className={ui.cn("gap-0 p-0 text-[13px]", drawer ? "w-full sm:max-w-md" : "flex max-h-[85vh] flex-col sm:max-w-lg")}>
            <P.Header className="gap-2 border-b px-5 py-4 text-left">
              <P.Title className="text-[15px] leading-none font-semibold">{T("额度", "Quota")}</P.Title>
              <P.Description className="text-[12px]">
                {T("Claude Code / Codex 的套餐额度和重置时间", "Claude Code / Codex plan quotas and reset times")}
                {loading && T(" · 刷新中…", " · refreshing…")}
              </P.Description>
            </P.Header>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
              {list.length ? (
                list.map((u) => (
                  <React.Fragment key={u.agent}>
                    <AgentCard u={u} />
                  </React.Fragment>
                ))
              ) : (
                <div className="text-[12px] text-muted-foreground">{usage ? T("没有额度数据：用 API key、Bedrock 这类登录没有套餐额度", "No quota data: sign-ins like an API key or Bedrock have no plan quota") : T("加载中…", "Loading…")}</div>
              )}
            </div>
            <P.Footer className="mt-0 flex-row justify-end border-t px-5 py-3">
              <ui.Button variant="outline" size="sm" disabled={loading} onClick={() => load(true)}>
                <icons.RefreshCw className={ui.cn("size-3.5", loading && "animate-spin")} /> {T("刷新", "Refresh")}
              </ui.Button>
            </P.Footer>
          </P.Content>
        </P.Root>
      );
    }

    // ---- the rail button, as tall as its rings: registered again when the number of accounts changes ----

    // The last count, so a reload starts at the right height instead of growing once the first answer comes
    let count = Math.max(1, g.storage.get<number>("rings") ?? 1);
    let offPanel: Dispose | undefined;
    function register() {
      offPanel?.();
      offPanel = g.slot("panel", Panel, {
        id: "quota",
        title: T("额度", "Quota"),
        icon: Rings,
        iconHeight: iconHeight(count),
        tallIcon: count > 1,
        click: () => openDetails(),
      });
    }
    function relayout() {
      if (!usage) return;
      const n = Math.max(1, shown().length);
      if (n === count) return;
      count = n;
      g.storage.set("rings", n);
      register();
    }
    register();
    load();

    const offs = [g.slot("overlay", Details), g.command({ id: "usage-meter.details", title: T("查看额度", "Show quotas"), run: () => openDetails() })];
    return () => {
      offPanel?.();
      offs.forEach((f) => f());
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVis);
    };
  },
});

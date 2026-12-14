/// <reference path="../gerdr.d.ts" />
// The Claude Code / Codex quotas, one rail button: its icon is a row per account (the agent's logo and how much of
// the window that runs out first is used), hovering it shows every account's 5-hour window and week as thin bars,
// clicking it opens the details (every quota and when it resets). Laid out like the "我的面板" add-on (today +
// quotas + SubHub), so the two look and behave alike.
//
// Logo + number rather than a ring per account: stacked rings all looked alike, said nothing until hovered and
// didn't say whose they were; a logo with a number reads at a glance, like a status bar.
//
// The button is as tall as its rows: one account (only Claude Code) keeps one rail cell, two make it 40px, three 58px.
// Gerdr gives the icon that height through iconHeight; when the number of accounts changes the panel is registered
// again with the new one. Gerdr before iconHeight: tallIcon, two cells for two or more.
//
// Asked every 3 minutes while the window is visible (the icon is always in sight); the backend caches, so several
// windows ask only once.

const POLL = 3 * 60_000;
const ROW = 14; // one account's row on the rail
const ROW_GAP = 4;

// The short window first, then the week; a per-model quota (本周 · Fable) at 0% goes last
function pickLimits(limits: UsageLimit[]) {
  const rank = (l: UsageLimit) => (l.percent === 0 && /·/.test(l.label) ? 2 : 0) + ((l.windowMins ?? 0) > 24 * 60 ? 1 : 0);
  const main = limits.filter((l) => !/·/.test(l.label));
  return [...(main.length ? main : limits)].sort((a, b) => rank(a) - rank(b)).slice(0, 2);
}

/** Per-model quotas (本周 · Fable) that have been used: each gets a line of its own under the agent. */
function modelLimits(limits: UsageLimit[]) {
  if (!limits.some((l) => !/·/.test(l.label))) return [];
  return limits.filter((l) => /·/.test(l.label) && l.percent > 0);
}

const tone = (p: number) => (p >= 90 ? "bad" : p >= 70 ? "warn" : "brand");
const isShort = (l: UsageLimit) => (l.windowMins ?? 0) <= 24 * 60;
/** Claude Code, then Codex, then the rest in the order the backend gave. */
const rank = (u: UsageInfo) => (u.agent === "claude" ? 0 : u.agent === "codex" ? 1 : 2);

/** The icon box's height on the rail for n rows stacked: one row keeps the one-cell box (20), more get theirs. */
const iconHeight = (n: number) => (n <= 1 ? 20 : n * ROW + (n - 1) * ROW_GAP + 8);

// Vendor logos (simple-icons / lobehub paths, the same Gerdr's agent list draws): add-ons can't reach Gerdr's
// AgentIcon, and a logo is what tells the rows apart. Fixed colours, like Gerdr's: they are the logo.
const CLAUDE =
  "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z";
const CODEX =
  "M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z";

export default defineAddon({
  setup(g) {
    // The interface's language (fixed while the page lives: Gerdr reloads on a change)
    const zh = g.locale() === "zh";
    const T = (a: string, b: string) => (zh ? a : b);
    const { React, ui, icons } = g;
    const { useState, useEffect } = React;

    // ---- one store the icon, the panel and the details read; subscribers re-render on change ----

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
    /** "4h 47m", "5d 8h", "12m". */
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
    /** A window's short name: the model of a per-model quota (本周 · Fable → Fable), else by its length — the
     * backend's labels follow the computer's language and run too long for the column ("This week"). */
    function windowName(l: UsageLimit) {
      const model = l.label.split(/\s*·\s*/)[1];
      if (model) return model;
      const m = l.windowMins ?? 0;
      return m === 300 ? T("5 小时", "5h") : m === 7 * 1440 ? T("本周", "Week") : l.label;
    }

    /** How full the window that runs out first is, or undefined without data. */
    function fullest(u: UsageInfo) {
      const ls = pickLimits(u.data?.limits ?? []);
      return ls.length ? Math.max(...ls.map((l) => l.percent)) : undefined;
    }

    // ---- pieces ----

    let gradients = 0;
    /** The agent's logo: Claude's starburst, Codex's cloud, else its initial on a muted tile. */
    function Logo({ u, size }: { u: UsageInfo; size: number }) {
      // the gradient needs an id unique on the page: the rail, the panel and the details draw it at once
      const gid = React.useMemo(() => `usage-meter-logo-${++gradients}`, []);
      if (u.agent === "claude")
        return (
          <svg viewBox="0 0 24 24" width={size} height={size} style={{ width: size, height: size }} className="shrink-0">
            <path fill="#D97757" d={CLAUDE} />
          </svg>
        );
      if (u.agent === "codex")
        return (
          <svg viewBox="0 0 24 24" width={size} height={size} style={{ width: size, height: size }} className="shrink-0">
            <defs>
              <linearGradient id={gid} gradientUnits="userSpaceOnUse" x1="12" x2="12" y1="0" y2="24">
                <stop stopColor="#B1A7FF" />
                <stop offset=".5" stopColor="#7A9DFF" />
                <stop offset="1" stopColor="#3941FF" />
              </linearGradient>
            </defs>
            <path fill={`url(#${gid})`} fillRule="evenodd" clipRule="evenodd" d={CODEX} />
          </svg>
        );
      if (u.agent === "agy")
        // Antigravity's own logo (antigravity.svg, from @lobehub/icons, MIT): its colours are blurred blobs under a
        // mask, too much to inline, so it ships as a file
        return <img src={g.asset("antigravity.svg")} width={size} height={size} alt="Antigravity" className="shrink-0" draggable={false} />;
      return (
        <span
          className="grid shrink-0 place-items-center rounded-[3px] bg-muted-foreground/25 leading-none font-semibold text-foreground/80"
          style={{ width: size, height: size, fontSize: Math.round(size * 0.68) }}
        >
          {(agentName(u)[0] ?? "?").toUpperCase()}
        </span>
      );
    }

    /** A thin bar filled with what's used (brand / warn ≥70 / bad ≥90). */
    function Bar({ used, className }: { used: number; className?: string }) {
      const v = Math.min(100, Math.max(0, used));
      return (
        <div className={ui.cn("h-1 overflow-hidden rounded-full bg-muted-foreground/15", className)}>
          {v > 0 && <div className={`h-full rounded-full bg-${tone(v)}`} style={{ width: `${Math.max(3, v)}%` }} />}
        </div>
      );
    }

    // ---- the icon: a row per account, its logo and the fuller of its two windows ----

    // Drawn to fit the box Gerdr gives: on the rail it is as tall as the rows need, a phone's is smaller and the rows
    // shrink with it. Logos in one column, numbers right-aligned in the next, so the digits line up.
    function Marks({ width, height }: { width: number; height: number }) {
      useStore();
      const list = shown();
      const n = Math.max(1, list.length);
      // Too small a box for a row each (a phone's drawer gives 24×24): only the account closest to running out, its
      // logo over its number; tapping opens the panel with all of them
      if ((height - (n - 1) * 2) / n < 10 && list.length > 1) {
        const worst = list.reduce((a, b) => ((fullest(b) ?? -1) > (fullest(a) ?? -1) ? b : a));
        const v = fullest(worst);
        const num = (cls?: string) => (
          <span
            style={{ fontSize: 7, padding: "0 1px" }}
            className={ui.cn(
              cls,
              "rounded-[3px] bg-background leading-none font-semibold tabular-nums",
              v == null ? "text-muted-foreground/50" : v >= 90 ? "text-bad" : v >= 70 ? "text-warn" : "text-muted-foreground",
            )}
          >
            {v == null ? "–" : Math.round(v)}
          </span>
        );
        // A square box (the phone drawer's 24×24): the logo the size of the neighbouring icons and centred like them,
        // the number a badge on its bottom-right corner — a logo over a number stood taller than the icons around it.
        // The drawer forces svgs to 16px, so the logo sets its size inline
        if (height >= 20)
          return (
            <div style={{ width, height }} className="relative grid place-items-center overflow-hidden">
              <Logo u={worst} size={14} />
              {num("absolute right-0 bottom-px")}
            </div>
          );
        // A short box: side by side
        return (
          <div style={{ width, height, gap: 2 }} className="flex items-center justify-center overflow-hidden">
            <Logo u={worst} size={Math.round(height * 0.7)} />
            {num()}
          </div>
        );
      }
      const row = Math.max(6, Math.min(ROW, (height - (n - 1) * ROW_GAP) / n));
      const logo = Math.round(row * 0.82);
      const font = Math.max(7, Math.round(row * 0.72));
      if (!list.length)
        return (
          <div style={{ width, height }} className="grid place-items-center text-muted-foreground">
            <icons.Gauge className="size-4" />
          </div>
        );
      return (
        <div
          style={{ width, height, gridTemplateColumns: `${logo}px auto`, gridAutoRows: row, columnGap: 2, rowGap: n > 1 ? ROW_GAP : 0 }}
          className="grid content-center items-center justify-center overflow-hidden"
        >
          {list.map((u) => {
            const v = fullest(u);
            return (
              <React.Fragment key={u.agent}>
                <Logo u={u} size={logo} />
                <span
                  // Always two digits wide at the row's size, so a 100 doesn't widen the column and push every other
                  // row's number away from its logo. A used-up window shows ✕ instead: 100 drawn small enough to fit
                  // two digits looked out of place beside them, and "used up" is all it has to say
                  style={{ fontSize: font, width: "2ch" }}
                  className={ui.cn(
                    "flex justify-end leading-none font-medium tabular-nums",
                    v == null ? "text-muted-foreground/50" : v >= 90 ? "text-bad" : v >= 70 ? "text-warn" : "text-muted-foreground",
                  )}
                >
                  {v != null && v >= 99.5 ? "✕" : v == null ? "–" : Math.round(v)}
                </span>
              </React.Fragment>
            );
          })}
        </div>
      );
    }

    // ---- the panel: an account per block — its logo, name and plan, then a line per window (5 小时, 本周, a used
    // per-model week) with a thin bar, the percent used and when it resets ----

    const line = "grid grid-cols-[3rem_1fr_2.25rem_3.25rem] items-center gap-x-2";

    function WindowLine({ l, now }: { l: UsageLimit; now: number }) {
      const secs = l.resetsAt ? (l.resetsAt - now) / 1000 : undefined;
      return (
        <div
          className={ui.cn(line, "py-[3px]")}
          title={T(`${l.label} 用了 ${pct(l.percent)}${l.resetsAt ? ` · ${hm(new Date(l.resetsAt))} 重置` : ""}`, `${l.label}: ${pct(l.percent)} used${l.resetsAt ? ` · resets ${hm(new Date(l.resetsAt))}` : ""}`)}
        >
          <span className="truncate text-[11px] text-muted-foreground">{windowName(l)}</span>
          <Bar used={l.percent} />
          <span className="text-right tabular-nums">{pct(l.percent)}</span>
          <span className="truncate text-right text-[11px] text-muted-foreground tabular-nums">{secs != null && secs > 0 ? left(secs) : ""}</span>
        </div>
      );
    }

    function Panel() {
      useStore();
      const list = shown();
      const now = Date.now();
      return (
        <div className="px-1.5">
          <div className="flex items-center justify-between px-2 pb-1">
            <span className="text-[11px] font-medium text-muted-foreground">{T("额度", "Usage")}</span>
            <button
              type="button"
              title={T("刷新", "Refresh")}
              disabled={loading}
              onClick={() => load(true)}
              className="-mr-1 rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-60"
            >
              <icons.RefreshCw className={ui.cn("size-3", loading && "animate-spin")} />
            </button>
          </div>
          {/* The whole list is one button, so the hover shows what a click opens */}
          <button
            type="button"
            className="block w-full space-y-1 text-left text-[12px]"
            title={T("看全部额度和重置时间", "See all quotas and reset times")}
            onClick={() => openDetails()}
          >
            {!list.length && <div className="px-2 py-1 text-muted-foreground">{usage ? T("没有套餐额度", "No plan quota") : T("加载中…", "Loading…")}</div>}
            {list.map((u) => {
              const limits = u.data?.limits ?? [];
              const main = pickLimits(limits);
              return (
                <div key={u.agent} className="rounded-md px-2 py-1.5 hover:bg-accent/60">
                  <div className="mb-1 flex min-w-0 items-center gap-1.5">
                    <Logo u={u} size={14} />
                    <span className={ui.cn("font-medium", u.error && !limits.length && "text-warn")}>{agentName(u)}</span>
                    {u.data?.plan && <span className="truncate text-muted-foreground">· {u.data.plan}</span>}
                    {u.error && <span className="ml-auto shrink-0 text-[11px] text-warn">{limits.length ? T("没刷新上", "Stale") : T("拿不到", "Unavailable")}</span>}
                  </div>
                  {[...main, ...modelLimits(limits)].map((l) => (
                    <React.Fragment key={l.kind + l.label}>
                      <WindowLine l={l} now={now} />
                    </React.Fragment>
                  ))}
                </div>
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

    /** One window in the details: its name, when it resets and the percent used, a full-width bar under them. */
    function Window({ label, value, reset }: { label: string; value: number; reset?: string }) {
      return (
        <div>
          <div className="flex items-baseline gap-2">
            <span className="shrink-0 font-medium">{label}</span>
            {reset && <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground tabular-nums">{reset}</span>}
            <span className="ml-auto shrink-0 tabular-nums">{pct(value)}</span>
          </div>
          <Bar used={value} className="mt-1.5 h-1.5" />
        </div>
      );
    }

    function AgentCard({ u }: { u: UsageInfo }) {
      const now = Date.now();
      return (
        <div className="rounded-lg border px-3.5 py-3">
          <div className="flex items-center gap-2">
            <Logo u={u} size={16} />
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
          <div className="mt-3 space-y-3">
            {(u.data?.limits ?? []).map((l) => {
              const ms = l.resetsAt ?? 0;
              const reset = ms
                ? ms <= now
                  ? T(`${hm(new Date(ms))} 重置`, `reset at ${hm(new Date(ms))}`)
                  : T(`${left((ms - now) / 1000)} 后重置 · ${hm(new Date(ms))}`, `resets in ${left((ms - now) / 1000)} · ${hm(new Date(ms))}`)
                : undefined;
              return (
                <React.Fragment key={l.kind + l.label}>
                  <Window label={l.label} value={l.percent} reset={reset} />
                </React.Fragment>
              );
            })}
          </div>
          {u.at && <div className="mt-3 text-[10px] text-muted-foreground">{T(`${ago(Date.now() - u.at)}更新 · 每 3 分钟自动刷新`, `Updated ${ago(Date.now() - u.at)} · refreshes every 3 min`)}</div>}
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

    // ---- the rail button, as tall as its rows: registered again when the number of accounts changes ----

    // The last count, so a reload starts at the right height instead of growing once the first answer comes
    let count = Math.max(1, g.storage.get<number>("rings") ?? 1);
    let offPanel: Dispose | undefined;
    function register() {
      offPanel?.();
      offPanel = g.slot("panel", Panel, {
        id: "quota",
        title: T("额度", "Quota"),
        icon: Marks,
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

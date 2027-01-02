// Agents in grouped or priority views: a line for what each is doing and one for where and on what model.
// Parents take their most urgent sub-agent's place. A viewed done agent stays in Needs me until left.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import * as herdr from "herdr";
import { agents, exec, terminals, panes, focused, home, machines, spaces, run, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout } from "herdr";
import { theme } from "./lib/readable.js";
import { folderColor, machineLook } from "./folder-colors.js";
import { limitWait } from "./lib/limit-wait.js";
import { caoWait } from "./lib/cao.js";
import { folderOfSpace, kidStatus, leadPanes, plainTurn, RANK, rankOf as baseRankOf, turnOf as agentTurnOf } from "./lib/grouping.js";
import { agentSince, isHelperFolded, syncHelperFoldOption, toggleHelperFold, trackAgentChanges } from "./lib/state.js";
import { cacheState, contextWindowFor, formatModelName, kTokens } from "./lib/pulse.js";
import { RADIUS } from "./lib/scale.js";
import { taskBag } from "./lib/tasks.js";
import { isMacOS, openAppBundle, openExternal, openUrl } from "./lib/platform.js";
import { cardFact, cardTitle, hoverCard, menu, menuFocus, menuTitle } from "./lib/controls.js";

export { leadPanes, folderOfSpace };

const readLayoutOptions = () => (typeof herdr.layoutOptions === "function" ? herdr.layoutOptions() ?? {} : {});

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const telling = live && live !== prog && !/^[~/]|^[A-Za-z]:\\/.test(live) && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
// Where an agent runs, when its space's name doesn't already say it.
export function folderNote(cwd, space) {
  const inHome = cwd === home() || cwd?.startsWith(`${home()}/`);
  const parts = (inHome ? cwd.slice(home().length) : cwd ?? "").split("/").filter(Boolean);
  if (!parts.length) return inHome ? "~" : null;
  return parts.at(-1) === space ? null : parts.slice(-2).join("/");
}

// The Inbox's "addressed" mark: `<ms>:<turn>`, cleared when the agent works or asks again.
const SETTLED = "relevo.addressed";
const DESKTOP_STATUS = { working: "working", blocked: "blocked", review: "done" };
const BAND = 28;

// Model and context from the agent's transcript (the Relevo mod reads it); while it rests, how long its
// prompt cache lasts, since the next message after that writes the whole context again.
function contextTag(t, a, c, now) {
  const { left } = cacheState(c, a.status, now / 1000);
  const cache = left === null ? null : left > 0 ? `· cache ${Math.ceil(left / 60)}m` : "· cache gone";
  const maxWin = contextWindowFor(c.model, c.context);
  const pct = Math.min(100, (c.context / maxWin) * 100);
  const label = formatModelName(c.model) || "Antigravity";
  return h_flex().id(`ctx-${a.address}`).flex_none().gap(5).items_center().text_color(left > 0 && left < 600 ? t.ansi3 : t.dim)
    .tooltip(`${label} · ${c.context.toLocaleString("en-US")} tokens of context (${Math.round(pct)}% of its window).${c.ttl ? ` Its prompt cache lasts ${c.ttl / 60} min after the last message; past that, the next message writes it all again.` : ""}`)
    .child(label)
    .child(div().relative().w(BAND).h(3).flex_none().rounded(2).bg(t.raised)
      .child(div().absolute().left(0).top(0).h(3).rounded(2).bg(pct >= CTX_WARN ? t.ansi3 : t.accent).w(Math.max(3, Math.round((BAND * pct) / 100)))))
    .child(kTokens(c.context))
    .when(Boolean(cache), (el) => el.child(cache));
}
const desktopLink = (id) => `claude://code/continue?session=${encodeURIComponent(id)}`;
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
// Herdr's own states, one section each; done means a result not seen yet.
const SECTION = {
  4: { id: "sec-me", label: "Needs me", status: "blocked" }, 3: { id: "sec-done", label: "Done", status: "done" },
  2: { id: "sec-flight", label: "Working", status: null }, 1: { id: "sec-idle", label: "Idle", status: null },
};
// Past this share of its window an agent's context band turns yellow.
const CTX_WARN = 80;
// Where a row's words start, past its glyph; the row's own padding and outline come before it.
// As long as Relevo waits for a copy to start (its desktop-copy.js).
const COPY_MS = 130000;
const GUTTER = 22, ROW_PAD = 7;
const HOVER_SETTLE_MS = 60;
const URGENT = { me: 2, flight: 1 };
// The Relevo mod's laneGlyph, kept here too: a mod can't import from another mod's folder.
export function laneGlyph(t, turn) {
  if (turn === "flight") return svg("mods/relevo/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
  if (turn === "ready") return svg("mods/relevo/icons/check.svg").size(13).flex_none().text_color(t.done);
  if (turn === "old") return div().size(6).flex_none().rounded_full().bg(t.idle).opacity(0.6);
  if (turn === "me") return div().size(8).flex_none().rounded_full().bg(t.blocked);
  return div().size(8).flex_none().rounded_full().border_1().border_color(t.accent);
}
const firstLine = (text) => String(text ?? "").trim().split("\n")[0].trim() || null;
const statusGlyph = (t, status) => laneGlyph(t, plainTurn(status));

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// Account chip from the Claude hook's labels; "borrowed" when it isn't the repo's account.
// The accounts and contexts come from the Relevo mod's config, through shared "relevo.setup".
// Every row asks for both; a draw reads them once (`frame`, set while render runs).
let frame = null;
const setup = () => frame?.setup ?? shared("relevo.setup") ?? { accounts: {}, contexts: [] };

const APP_PROVIDER = { claude: "claude", "claude-code": "claude", codex: "codex", antigravity: "agy", agy: "agy" };

function repoContext(cwd) {
  if (frame?.repos.has(cwd)) return frame.repos.get(cwd);
  const { contexts } = setup(), parts = (cwd ?? "").split("/");
  const folders = frame?.folders ?? shared("space-folders")?.[""]?.list ?? [];
  const owner = contexts.slice(1).find((c) => {
    const names = folders.find((f) => f.id === c.key)?.match?.split(", ") ?? [];
    return names.some((n) => n && parts.includes(n));
  });
  const ctx = owner ?? contexts[0] ?? null;
  frame?.repos.set(cwd, ctx);
  return ctx;
}

function resolvedAccountKey(a, labels) {
  const { accounts, apps } = setup();
  const appName = a.program?.key ?? a.app;
  const appProvider = APP_PROVIDER[appName] ?? null;
  const appKey = apps?.[appName] ?? null;
  const rawLabel = labels["agent.account"] || null;
  const labelProvider = rawLabel ? (accounts[rawLabel]?.provider ?? APP_PROVIDER[rawLabel] ?? null) : null;
  const validLabel = rawLabel && !(labelProvider && appProvider && labelProvider !== appProvider) ? rawLabel : null;
  return validLabel || appKey;
}

// Background shells or wakeups the Claude hook reports (agent.bg); full text in the tooltip.
function backgroundTag(t, a, labels) {
  const bg = labels["agent.bg"];
  if (!bg) return null;
  const glyph = [...bg][0], n = /\d+/.exec(bg)?.[0] ?? "";
  return div().id(`bg-${a.address}`).flex_none().text_size(11).text_color(t.working)
    .tooltip(`Running in the background: ${bg.slice(glyph.length).trim()}. You'll be told when it finishes.`)
    .child(`${glyph}${n}`);
}

// A letter inside a 14px chip, not text to read.
const CHIP_LETTER = 9;

function accountTag(t, a, labels, pane, { ticket = true } = {}) {
  const { accounts } = setup();
  const acctKey = resolvedAccountKey(a, labels);
  const acc = accounts[acctKey], jira = ticket ? labels["agent.jira"] : null;
  if (!acc && !jira) return null;
  const ctx = repoContext(pane?.cwd ?? a.cwd);
  const expectedKey = acc ? ((acc.provider ?? "claude") === "codex" ? (ctx?.codexAccount ?? null) : (ctx?.account ?? null)) : null;
  const borrowed = Boolean(acc && !acc.single && expectedKey && acctKey !== expectedKey);
  const tip = [acc && `${acc.label} account${borrowed ? `, borrowed: this repo uses ${accounts[expectedKey]?.label ?? "another"}` : ""}`, jira].filter(Boolean).join(" · ");
  // Local agents only: a handoff reads and starts things on this computer.
  const canMove = Boolean(acc) && !a.address.includes("/");
  return h_flex().id(`acct-${a.address}`).flex_none().gap(4).items_center().tooltip(canMove ? `${tip} · Click to continue with another account` : tip)
    .when(canMove, (el) => el.cursor_pointer().on_click((_e, cx) => {
      cx.stop_propagation();
      run(`relevo.handoff-agent-${a.address}`);
    }))
    .when(Boolean(jira), (el) => el.child(div().text_size(11).text_color(t.dim).child(jira)))
    .when(Boolean(acc), (el) => el.child(div().size(14).rounded(4).bg(acc.bg).text_color(acc.fg).text_size(CHIP_LETTER).font_bold()
      .flex().items_center().justify_center().when(borrowed, (c) => c.border(1.5).border_color(t.ansi3)).child(acc.letter)));
}

const CI = {
  SUCCESS: ["✓", "ansi2", "CI passed"], FAILURE: ["✕", "ansi1", "CI failed"], ERROR: ["✕", "ansi1", "CI failed"],
  PENDING: ["◌", "ansi3", "CI running"], EXPECTED: ["◌", "ansi3", "CI running"], CANCELLED: ["⊘", "ansi3", "CI cancelled"],
};

// The card beside an agent's row: what the row shortens or has no room for.
export const agentCard = (t, { name, what, account, cwd, branch, pr, machine }) => [
  cardTitle(name),
  what && div().text_color(t.muted).child(what),
  account && cardFact(t, "Account", account),
  cwd && cardFact(t, "Folder", cwd),
  branch && cardFact(t, "Branch", branch),
  pr && cardFact(t, "PR", `#${pr.number}${CI[pr.ci] ? ` · ${CI[pr.ci][2]}` : ""}`),
  machine && cardFact(t, "Machine", machine),
];

// The agent's PR: number, CI and size. A click opens it instead of focusing the agent.
function prTag(t, a, pr) {
  const [glyph, color, says] = CI[pr.ci] ?? [];
  return h_flex().id(`pr-${a.address}`).flex_none().gap(4).items_center().cursor_pointer().text_color(t.muted)
    .hover((s) => s.text_color(t.foreground)).tooltip(`${says ? `${says} · ` : ""}Open PR #${pr.number}`)
    .on_click((_e, cx) => {
      cx.stop_propagation();
      openUrl(pr.url);
    })
    .child(`#${pr.number}`)
    .when(Boolean(glyph), (el) => el.child(div().font_semibold().text_color(t[color]).child(glyph)))
    .child(div().text_color(t.ansi2).child(`+${pr.add}`))
    .child(div().text_color(t.ansi1).child(`−${pr.del}`));
}

function storedJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback; } catch { return fallback; }
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return void taskBag(this).track(menuFocus(this, cx));
    this.folded = new Set();
    this.helperToggled = new Set();
    this.lastFoldHelpers = null;
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = storedJson("changed", {});
    this.pendingPins = storedJson("pins", []);
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    taskBag(this).track(cx.timer.every(30000, (cx) => { if (window?.()?.visible !== false) cx.notify(); }));
  }

  close() {
    taskBag(this).cancelAll();
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    if (!trackAgentChanges(this.changed, list, now)) return;
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(live) {
    if (!this.pendingPins.length) return;
    const listed = new Map(live.map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a, now = Date.now()) {
    return agentSince(this.changed, a, now);
  }

  // Looking at a done agent makes it idle; it stays with Done until you leave
  // it rather than drop away under you. Any other change moves it at once.
  hold(list) {
    const cur = list.find((a) => a.focused);
    const same = cur && cur.address === this.held?.address;
    // Arriving, or any change but done turning idle, sets what it was.
    if (!same || cur.status !== "idle") this.held = cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  }

  // Asking needs me; a result not yet seen came back. A helper that asks or works puts its parent there too.
  turnOf(a) {
    return agentTurnOf(a, this.subStates);
  }

  rank(a) {
    return baseRankOf(a, this.held);
  }

  sortMenu(t) {
    const on = sortOf().id;
    return menu(t, this, "sort-menu", [{ el: menuTitle(t, "sort-title", "Sort agents") }, ...SORTS.map((s) => ({
      id: `sort-${s.id}`, label: s.label,
      run: () => {
        setShared("agents.sort", s.id);
        closeOverlay(props().overlay);
      },
      icon: svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted),
      note: s.id === on ? svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground) : null,
      spoken: s.id === on ? `${s.label}, current` : s.label,
    }))]);
  }

  // Settled: out of the way under its own group until the agent works or asks again.
  settleButton(t, a, all, on) {
    return div()
      .id(`settle-${a.address}`)
      .flex_none()
      .px(3)
      .rounded(4)
      .text_size(13)
      .text_color(on ? t.accent : t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).active((s) => s.bg(t.selected))
      .tooltip(on ? "Back to the list" : "Settle: out of the way until it works or asks again")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        const turn = all.find((k) => k.address === a.address)?.turn ?? 0;
        exec("hc", ["label", a.address, `${SETTLED}=${on ? "" : `${Date.now()}:${turn}`}`]);
        this.hovered = null;
        cx.notify();
      })
      .child("✓");
  }

  // Claude Desktop's sessions that work, ask or wait for a review, from the Relevo mod; settled ones stay out.
  desktopSessions() {
    const settled = shared("relevo.desktop.settled") ?? {};
    return (shared("relevo.desktop") ?? []).filter((s) => DESKTOP_STATUS[s.state] && !(settled[s.id] >= s.at));
  }

  // Claude Code outside Herdr, CLI background sessions and Antigravity ones; settled ones stay out. A folder with a live
  // Antigravity agent keeps its conversations there: they can't be told from that agent's.
  elsewhereSessions(agyFolders = new Set()) {
    const open = (key) => {
      const settled = shared(`${key}.settled`) ?? {};
      return (shared(key) ?? []).filter((s) => DESKTOP_STATUS[s.state] && !(settled[s.id] >= s.at));
    };
    return [...open("relevo.elsewhere"), ...open("relevo.agy").filter((s) => !agyFolders.has(s.cwd))];
  }

  // A session outside Herdr reads like an agent: what it does or needs. A click opens its last words here.
  outsideRow(t, s, now, { prefix, where = null, whereIcon = null, open: go = null, secondary = null, settleKind = null }) {
    const turn = plainTurn(DESKTOP_STATUS[s.state]), open = this.openOutside === s.id, me = turn === "me";
    const what = s.state === "working" ? s.doing ?? firstLine(s.said) ?? "working" : s.state === "blocked" ? s.needs || "asks you" : firstLine(s.said) || s.detail || s.title;
    const said = open && s.said ? (s.said.length > 320 ? `${s.said.slice(0, 319)}…` : s.said) : null;
    const rowPad = this.compactRows ? 5 : ROW_PAD, rowH = this.compactRows ? 24 : 28;
    const settleOutside = (cx) => {
      // Reviews saves these marks; with it off they still hold here.
      const list = `relevo.${settleKind}`, listed = new Set((shared(list) ?? []).map((x) => x.id));
      const marks = Object.entries(shared(`${list}.settled`) ?? {}).filter(([id]) => listed.has(id));
      setShared(`${list}.settled`, { ...Object.fromEntries(marks), [s.id]: Math.ceil(Date.now() / 1000) });
      if (this.openOutside === s.id) this.openOutside = null;
      cx.notify();
    };
    return v_flex()
      .id(`${prefix}-${s.id}`)
      .px(rowPad)
      .flex_none()
      .rounded(8)
      .border_1()
      .border_color(open ? t.accent : `${t.accent}00`)
      .when(open, (el) => el.bg(t.selected))
      .cursor_pointer()
      .hover((el) => el.bg(t.hover)).active((el) => el.bg(t.selected))
      .tooltip(s.title || s.cwd || s.project)
      .on_click((_e, cx) => { this.openOutside = open ? null : s.id; cx.notify(); })
      .child(h_flex().h(rowH).flex_none().items_center().gap(8)
        .child(h_flex().w(14).flex_none().justify_center().child(laneGlyph(t, turn)))
        .child(h_flex().flex_1().min_w(0).gap(7).items_center()
          .child(div().flex_none().max_w(what ? 130 : 220).truncate().font_medium().text_color(t.foreground).child(s.project))
          .when(Boolean(what), (el) => el.child(div().id(`${prefix}-what-${s.id}`).flex_1().min_w(0).truncate().text_color(me ? t.blocked : t.muted).child(what))))
        .when(Boolean(whereIcon), (el) => el.child(div().flex_none().tooltip(where || "Claude Desktop")
          .child(svg(`mods/relevo/icons/${whereIcon}.svg`).size(12).flex_none().text_color(t.dim))))
        .when(!whereIcon && Boolean(where), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(where)))
        .when(s.state !== "working", (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - s.at * 1000)))))
      .when(open, (el) => el.child(v_flex().id(`${prefix}-more-${s.id}`).pl(GUTTER).pb(6).gap(5).text_size(11).text_color(t.muted)
        .when(Boolean(s.title) && s.title !== s.project, (c) => c.child(div().truncate().text_color(t.dim).child(s.title)))
        .when(Boolean(said), (c) => c.child(div().id(`${prefix}-said-${s.id}`).text_color(t.foreground).child(said)))
        .when(Boolean(go || secondary || settleKind), (c) => c.child(h_flex().gap(6).items_center().flex_wrap()
          .when(Boolean(secondary), (b) => b.child(div().id(`${prefix}-pull-${s.id}`).px(6).h(22).flex().flex_none().items_center().whitespace_nowrap().rounded(5).border_1()
            .border_color(t.accent).text_color(t.foreground).hover((b) => b.bg(t.hover)).active((b) => b.bg(t.selected))
            .on_click((_e, cx) => { cx.stop_propagation(); secondary.run(); })
            .child(secondary.label)))
          .when(Boolean(go), (b) => b.child(div().id(`${prefix}-open-${s.id}`).px(6).h(22).flex().flex_none().items_center().whitespace_nowrap().rounded(5).border_1()
            .border_color(t.border).text_color(t.foreground).hover((b) => b.bg(t.hover)).active((b) => b.bg(t.selected))
            .when(Boolean(go.tip), (el) => el.tooltip(go.tip))
            .on_click((_e, cx) => { cx.stop_propagation(); go.run(); })
            .child(go.label)))
          .when(Boolean(settleKind) && s.state !== "working", (b) => b.child(div().id(`${prefix}-settle-${s.id}`).px(6).h(22).flex().flex_none().items_center().whitespace_nowrap().rounded(5).border_1()
            .border_color(t.border).text_color(t.muted).hover((b) => b.bg(t.hover).text_color(t.foreground)).active((b) => b.bg(t.selected))
            .tooltip("Settle: hide until this session does something new")
            .on_click((_e, cx) => { cx.stop_propagation(); settleOutside(cx); })
            .child("✓ Settle")))))));
  }

  desktopRow(t, s, now, where = {}) {
    return this.outsideRow(t, s, now, { prefix: "dk", settleKind: "desktop", ...where,
      // Its transcript was found in one of your accounts, so a copy can go on here.
      // Relevo settles the session once the copy runs.
      secondary: s.account && !(now - shared("relevo.desktop.copying")?.[s.id]?.at < COPY_MS) ? { label: "Pull here", run: () => run(`relevo.pull-desktop-${s.id}`) } : null,
      open: { label: "Desktop", tip: "Open in Claude Desktop", run: () => openExternal(desktopLink(s.id)) } });
  }

  elsewhereRow(t, s, now) {
    if (s.provider === "agy") {
      return this.outsideRow(t, s, now, { prefix: "ew", where: "Antigravity", settleKind: "agy",
        // While a turn runs, another program has it.
        open: s.state === "working" ? null : { label: "Resume here", run: () => run(`relevo.open-agy-${s.id}`) } });
    }
    if (s.background === true) {
      return this.outsideRow(t, s, now, { prefix: "ew", where: "Background", settleKind: "elsewhere",
        open: { label: "Open here", run: () => run(`relevo.attach-bg-${s.id}`) } });
    }
    return this.outsideRow(t, s, now, { prefix: "ew", where: s.app || null, settleKind: "elsewhere",
      open: s.bundle && isMacOS() ? { label: `Show ${s.app || "the app"}`, run: () => openAppBundle(s.bundle) } : null });
  }

  // One section per state, everything shown. Claude Desktop and other terminals' sessions join the section of theirs.
  byState(t, { pinned, rest, settled, desktop, elsewhere, header, withKids, rankOf, now }) {
    const outside = [...desktop.map((s) => ({ s, row: () => this.desktopRow(t, s, now, { where: "Claude Desktop", whereIcon: "desktop" }) })),
    ...elsewhere.map((s) => ({ s, row: () => this.elsewhereRow(t, s, now) }))];
    const turnOf = (x) => (x.s ? plainTurn(DESKTOP_STATUS[x.s.state]) : this.turnOf(x));
    const section = (rank) => {
      const agents = rest.filter((a) => (rankOf(a) || RANK.idle) === rank), others = outside.filter((o) => RANK[DESKTOP_STATUS[o.s.state]] === rank);
      if (!agents.length && !others.length) return [];
      const g = { ...SECTION[rank], members: [...agents, ...others], turn: turnOf };
      return [header(g), ...(this.folded.has(g.id) ? [] : [...agents.flatMap(withKids), ...others.map((o) => o.row())])];
    };
    return [
      ...(pinned.length ? [header({ id: "pinned", label: "Pinned", status: null, members: pinned }), ...(this.folded.has("pinned") ? [] : pinned.flatMap(withKids))] : []),
      ...[RANK.blocked, RANK.done, RANK.working, RANK.idle].flatMap(section),
      ...(settled.length ? [header({ id: "settled", label: "Settled", status: null, members: settled, turn: (a) => plainTurn(a.status) }),
        ...(this.folded.has("settled") ? [] : settled.flatMap(withKids))] : []),
    ];
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it; `seen` guards cycles.
  tree(all, addr, lead = [], seen = new Set([addr])) {
    const kids = (this.kids?.get(addr) ?? all.filter((k) => k.parent === addr && k.state === "live")).filter((k) => !seen.has(k.address));
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      const next = new Set(seen);
      next.add(k.address);
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"], next),
      ];
    });
  }

  subRow(t, s, shown) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(this.compactRows ? 22 : 26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(13)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
      .on_click(() => this.peek(k.address))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(h_flex().w(14).flex_none().justify_center().child(statusGlyph(t, st)));
  }

  render(cx) {
    frame = { setup: shared("relevo.setup") ?? { accounts: {}, contexts: [] }, folders: shared("space-folders")?.[""]?.list ?? [], repos: new Map() };
    try {
      return this.draw(cx);
    } finally {
      frame = null;
    }
  }

  draw(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const opts = readLayoutOptions();
    const compact = Boolean(opts.compact_sidebar);
    const foldHelpers = syncHelperFoldOption(this.helperToggled, this.lastFoldHelpers, opts.fold_helpers);
    this.lastFoldHelpers = foldHelpers;
    this.compactRows = compact;
    const rowPad = compact ? 5 : ROW_PAD, rowH = compact ? 24 : 28, railH = compact ? 22 : 26;
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals(), live = all.filter((k) => k.state === "live");
    // Children by parent once per render; tree() runs for every agent, twice.
    this.kids = new Map();
    for (const k of live) if (k.parent) this.kids.set(k.parent, [...(this.kids.get(k.parent) ?? []), k]);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    this.hold(list);
    const byPriority = sort.id === "priority";
    const terms = new Map(live.map((k) => [k.address, k]));
    // What an agent waiting for its plan limit to reset or CAO workers says, by address.
    const waits = new Map(list.map((a) => [a.address, limitWait(terms.get(a.address)?.labels, { status: a.status, turn: terms.get(a.address)?.turn, now: now / 1000 }).says]));
    const caoWaits = new Map(list.map((a) => [a.address, caoWait(terms.get(a.address)?.labels, { status: a.status }).says]));
    this.subStates = new Map(list.map((a) => [a.address, this.tree(live, a.address).map((s) => kidStatus(s.t, this.listed))]));
    const urgency = new Map(list.map((a) => [a.address, Math.max(waits.get(a.address) || caoWaits.get(a.address) ? RANK.working : this.rank(a), ...this.subStates.get(a.address).map((s) => RANK[s] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    this.migratePins(live);
    const marks = new Map(live.map((k) => [k.address, k.labels?.[SETTLED] ?? ""]));
    const isSettled = (a) => Boolean(marks.get(a.address)) && a.status !== "working" && a.status !== "blocked" && !caoWaits.get(a.address);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned && !isSettled(a));
    const settled = list.filter((a) => !a.pinned && isSettled(a));
    list = [...pinned, ...rest, ...settled];
    const order = list.map((a) => a.address);
    if (order.join(" ") !== this.order) {
      this.order = order.join(" ");
      setAgentOrder(order);
    }

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      // Folded, a helper that needs you still shows, as in Herdr's Helpers option.
      const kept = isHelperFolded(this.helperToggled, foldHelpers, a.address) ? subs.filter((s) => kidStatus(s.t, this.listed) === "blocked") : subs;
      return [r, ...kept.map((s) => this.subRow(t, s, shown))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !isHelperFolded(this.helperToggled, foldHelpers, a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).active((s) => s.bg(t.selected))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          toggleHelperFold(this.helperToggled, a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read panes once: every host read copies the whole list into JS.
    const spaceList = spaces(), ps = panes();
    const leads = leadPanes(ps), paneOf = new Map(ps.map((p) => [p.pane, p]));
    const tabLabels = new Map(spaceList.flatMap(s => s.tabs).map(tab => [tab.id, title(tab, leads.get(tab.id))]));
    const rowLabels = new Map(list.map(a => [a.address, tabLabels.get(a.tab) ?? (a.title || a.program?.name || "")]));
    const label = (a) => rowLabels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const labels = new Map(live.map((k) => [k.address, k.labels ?? {}]));
    // What every row reads from the Relevo mod, once per render.
    const reasons = shared("relevo.reasons") ?? {}, folders = shared("space-folders"), agentPRs = shared("relevo.agentPRs") ?? {};
    const contexts = shared("relevo.agentContext") ?? {}, machineList = machines(), awayWhy = shared("relevo.machines") ?? {};
    const row = (a, i, subs = []) => {
      // A settled result has been dealt with, so it no longer waits on me.
      const waitReset = waits.get(a.address);
      const caoWaitSays = caoWaits.get(a.address);
      const waitNote = waitReset ?? caoWaitSays;
      const baseTurn = isSettled(a) ? plainTurn(a.status) : this.turnOf(a);
      const turn = waitNote && baseTurn !== "me" ? "flight" : baseTurn, me = turn === "me";
      // What waits on me keeps its first line for the reason: its ticket and age go to the line below.
      const queued = byPriority && !a.pinned && !isSettled(a) && !waitNote && (me || this.rank(a) === RANK.done), tight = queued && !a.focused;
      const own = labels.get(a.address) ?? {};
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      const look = machine ? machineLook(machine, machineList) : null, away = Boolean(look?.away);
      const awayWord = awayWhy[machine]?.state === "needs_login" ? "needs login" : "offline";
      const machineTip = machine && `${machine}${away ? ` (${awayWord})` : ""}`;
      const dot = (size) => div().id(`machine-${a.address}`).size(size).flex_none().rounded_full().bg(look.color).tooltip(machineTip);
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(railH)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .when(away, (el) => el.opacity(0.5))
          .when(Boolean(look), (el) => el.child(dot(6)))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(laneGlyph(t, turn)));
      }
      // The rail shows a number and a glyph: the chips are built only for the full row.
      const tag = accountTag(t, a, own, paneOf.get(a.pane), { ticket: !tight });
      const bg = backgroundTag(t, a, own);
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused && !caoWaitSays;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).active((s) => s.bg(t.selected))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      const reply = div()
        .id(`reply-${a.address}`)
        .flex_none()
        .px(3)
        .rounded(4)
        .text_size(13)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground)).active((s) => s.bg(t.selected))
        .tooltip("Send a message or a quick reply")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run(`relevo.quick-reply-${a.address}`);
        })
        .child("↩");
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      const cwd = paneOf.get(a.pane)?.cwd ?? a.cwd;
      const pr = agentPRs[a.address], ctx = contexts[a.address];
      // What it is doing or needs; skip generic program/space stutter ("gos · claude").
      const lower = (s) => String(s ?? "").trim().toLowerCase();
      const redundant = more && (lower(more) === lower(name) || lower(more) === lower(a.program?.name) || lower(more) === lower(a.program?.key));
      const told = full && more && !redundant ? more : null;
      const helper = me && a.status !== "blocked" && a.status !== "done" ? "a helper needs you"
        : this.subStates.get(a.address)?.includes("working") && a.status !== "working" ? "a helper is working" : null;
      const liveDoing = a.status === "working" ? (ctx?.doing ?? null) : null;
      const what = a.status === "blocked" ? reasons[a.address] ?? told ?? "needs an answer"
        : helper ?? (waitNote ?? (a.status === "done" ? (pr ? `finished #${pr.number}` : told ?? "finished")
        : liveDoing ?? (pr ? `${a.status === "working" ? "writing" : "finished"} #${pr.number}` : told)));
      const selected = Boolean(a.focused);
      const rested = (a.status === "idle" || a.status === "done") && !caoWaitSays;
      const quiet = a.status === "working" && !caoWaitSays && ctx?.quietSince ? duration(now - ctx.quietSince) : null;
      const quietTag = quiet ? div().id(`quiet-${a.address}`).flex_none().px(5).h(17).flex().items_center().rounded(RADIUS.chip)
        .bg(`${t.ansi3}26`).text_size(11).font_medium().text_color(t.ansi3).cursor_pointer()
        .hover((el) => el.bg(`${t.ansi3}40`)).active((el) => el.bg(`${t.ansi3}59`))
        .tooltip(`Its screen and transcript have not changed for ${quiet} · Click to peek`)
        .on_click((_e, cx) => { cx.stop_propagation(); this.peek(a.address); })
        .child(`quiet ${quiet}`) : null;
      const line = h_flex().id(`line-${a.address}`)
        .h(rowH)
        .flex_none()
        .items_center()
        .gap(8)
        .child(h_flex().id(`agent-fold-${a.address}`).w(14).flex_none().justify_center()
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            toggleHelperFold(this.helperToggled, a.address);
            cx.notify();
          })).child(laneGlyph(t, turn)))
        .child(h_flex().flex_1().min_w(0).gap(7).items_center()
          .when(Boolean(look), (el) => el.child(dot(7)))
          .child(div().flex_none().max_w(what ? 130 : 220).truncate().when(a.status === "done" && !waitNote, (n) => n.font_semibold()).when(a.status !== "done" || Boolean(waitNote), (n) => n.font_medium())
            .text_color(idle ? t.muted : t.foreground).child(name))
          .when(Boolean(what), el => el.child(div().id(`what-${a.address}`).flex_1().min_w(0).truncate()
            .text_color(me ? t.blocked : t.muted).child(what))))
        .when(Boolean(quietTag), el => el.child(quietTag))
        .when(Boolean(bg), el => el.child(bg))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(away, el => el.child(div().id(`offline-${a.address}`).flex_none().text_size(11).text_color(t.blocked).child(awayWord)))
        .when(this.hovered === a.address && !away, el => el.child(reply)
          .when(rested, (el) => el.child(this.settleButton(t, a, all, isSettled(a))))
          .child(pin))
        .when(this.hovered !== a.address && !away && a.status !== "working" && !caoWaitSays && Boolean(when) && !tight, el => el.child(div().id(`age-${a.address}`).flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .when(Boolean(tag), el => el.child(tag));
      // The second line, on every row: where it runs, its PR and model. What waits on me also moves its age,
      // ticket and branch here, so its first line keeps the reason.
      const below = () => {
        const pic = icon(a.program, 12, t.muted), ctx = contexts[a.address];
        const place = folderOfSpace(spaceList.find((s) => s.id === a.space), folders, ps);
        const folder = folderNote(cwd, a.space_name);
        const extra = told && told !== what ? told : null;
        const raw = tight ? paneOf.get(a.pane)?.branch : null, ticket = tight ? own["agent.jira"] : null;
        const branch = raw && raw !== "main" && raw !== "master" ? raw : null, age = tight && when ? duration(now - when) : null;
        if (!(pic || place || pr || ctx || machine || folder || extra || age || ticket || branch)) return null;
        return h_flex().id(`more-${a.address}`).h(16).mb(5).pl(GUTTER).gap(6).items_center().overflow_hidden().text_size(11).text_color(t.dim)
          .when(Boolean(age), (el) => el.child(div().id(`age-${a.address}`).flex_none().child(age)))
          .when(Boolean(ticket), (el) => el.child(div().id(`ticket-${a.address}`).flex_none().child(ticket)))
          .when(Boolean(pic), (el) => el.child(pic))
          .when(Boolean(place), (el) => el.child(div().id(`in-folder-${a.address}`).flex_none().tooltip(place.name)
            .child(svg("mods/workspace-chrome/folder.svg").size(12).text_color(folderColor(place.color, t.dim)))))
          .when(Boolean(branch), (el) => el.child(div().id(`branch-${a.address}`).flex_shrink(1).min_w(0).truncate().child(branch)))
          .when(Boolean(pr), (el) => el.child(prTag(t, a, pr)))
          .when(Boolean(ctx), (el) => el.child(contextTag(t, a, ctx, now)))
          .when(Boolean(machine), (el) => el.child(div().flex_none().text_color(look.color).child(machineTip)))
          .when(Boolean(folder), (el) => el.child(div().id(`folder-${a.address}`).flex_none().max_w(110).truncate().child(folder)))
          .when(Boolean(extra), (el) => el.child(div().id(`detail-${a.address}`).flex_1().min_w(0).truncate().child(extra)));
      };
      const second = below();
      return v_flex()
        .id(`ag-${a.address}`)
        .px(rowPad)
        .flex_none()
        .rounded(8)
        .border_1()
        .border_color(selected ? t.accent : `${t.accent}00`)
        .when(selected, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected))
        .on_hover((on, cx) => {
          // Moving to the next row redraws once, on its enter; leaving the list redraws a moment later.
          const seq = this.hoverSeq = (this.hoverSeq ?? 0) + 1;
          if (on) { this.hovered = this.cardFor = a.address; cx.notify(); return; }
          if (this.hovered !== a.address) return;
          this.hovered = null;
          taskBag(this).replace("hover", cx.timer.after(HOVER_SETTLE_MS, (cx) => { if (seq === this.hoverSeq) cx.notify(); }));
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .when(away, (el) => el.opacity(0.5))
        // Entering a row redraws it, so only that row builds its card, and keeps it when the pointer leaves for the card.
        .child(hoverCard(t, `card-${a.address}`, line, this.cardFor === a.address ? agentCard(t, {
          name, what, account: setup().accounts[resolvedAccountKey(a, own)]?.label, cwd, branch: paneOf.get(a.pane)?.branch, pr, machine: machineTip,
        }) : []))
        .when(Boolean(second), (el) => el.child(second));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const g = byPriority ? SECTION[r] : { id: `sp-${a.space}`, label: a.space_name || "", status: null, space: true };
      if (groups.at(-1)?.id === g.id) groups.at(-1).members.push(a);
      else groups.push({ ...g, members: [a] });
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const turns = g.members.map(g.turn ?? ((a) => {
        const base = this.turnOf(a);
        return (waits.get(a.address) || caoWaits.get(a.address)) && base !== "me" ? "flight" : base;
      }));
      const top = turns.reduce((m, turn) => ((URGENT[turn] ?? 0) > (URGENT[m] ?? 0) ? turn : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.space ? g.label : g.label.toUpperCase()))
        .when(byPriority || !open, (el) => el.child(div().font_semibold().text_color(t.muted).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(Boolean(top) && !g.id.startsWith("sec-"), (el) => el.child(laneGlyph(t, top)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    if (settled.length) groups.push({ id: "settled", label: "Settled", status: null, members: settled, turn: (a) => plainTurn(a.status) });
    const members = (g) => g.members.flatMap(withKids);
    const agyFolders = new Set(live.filter((k) => k.agent === "agy" || k.agent === "antigravity")
      .map((k) => (ps.find((p) => p.terminal === k.address)?.cwd ?? k.cwd ?? "").replace(/\/+$/, "")));
    const desktop = collapsed ? [] : this.desktopSessions();
    const elsewhere = collapsed ? [] : this.elsewhereSessions(agyFolders);
    const rows = collapsed
      ? list.flatMap(withKids)
      : byPriority ? this.byState(t, { pinned, rest, settled, desktop, elsewhere, header, withKids, rankOf, now })
      : [
        ...groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : members(g))]),
        ...(desktop.length ? [header({ id: "desktop", label: "Claude Desktop", status: null, members: desktop, turn: (s) => plainTurn(DESKTOP_STATUS[s.state]) }),
          ...(this.folded.has("desktop") ? [] : desktop.map((s) => this.desktopRow(t, s, now)))] : []),
        ...(elsewhere.length ? [header({ id: "elsewhere", label: "Elsewhere", status: null, members: elsewhere, turn: (s) => plainTurn(DESKTOP_STATUS[s.state]) }),
          ...(this.folded.has("elsewhere") ? [] : elsewhere.map((s) => this.elsewhereRow(t, s, now)))] : []),
      ];

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11).font_medium().text_color(t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "relevo-agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && !desktop.length && !elsewhere.length && !collapsed, (el) =>
        el.child(div().px(12).text_size(13).text_color(t.dim).child("No active agents")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}

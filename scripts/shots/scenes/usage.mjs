// Tokens & Usage with demo data: STATE=full (default), reading or empty; HOVER=n puts the pointer on the bar n days back.
const PROJECTS = [["api-gateway", 1], ["web", 0.62], ["billing", 0.41], ["docs", 0.18], ["infra", 0.09]];
const SURFACES = [["terminal", "personal", 0.55], ["desktop", "personal", 0.25], ["codex", "codex", 0.2]];
// One week's shape, repeated: quiet weekends, a heavy midweek.
const WEEK = [0.35, 0.8, 1, 0.9, 0.6, 0.15, 0.05];

export default async function scene({ fake, cx, flush, load }) {
  const { UsageDialog } = await load("mods/relevo/usage.js");
  const { dayKey } = await load("mods/relevo/lib/usage.js");
  const state = process.env.STATE ?? "full", back = (n) => {
    const d = new Date();
    d.setDate(d.getDate() - n);
    return d;
  };
  fake.props = { overlay: "shot", role: "usage" };
  const view = new UsageDialog();
  view.init(fake.props, cx);
  await flush();
  view.range = "14d";
  if (state === "reading") Object.assign(view, { report: null, loaded: false });
  else {
    const rows = state === "empty" ? [] : Array.from({ length: 14 }, (_, n) => PROJECTS.flatMap(([project, weight]) => SURFACES.map(([surface, account, part]) => {
      const write = Math.round(2_400_000 * WEEK[back(n).getDay()] * weight * part);
      return { day: dayKey(back(n)), account, surface, project, kind: "main", input: Math.round(write / 40), write, read: write * 6, output: Math.round(write / 9) };
    }))).flat();
    Object.assign(view, { report: { updated: Date.now() / 1000 - 180, rows, sessions: [] }, loaded: true });
  }
  if (process.env.HOVER) view.hoverDay = dayKey(back(Number(process.env.HOVER)));
  return { el: view.render(cx), width: 880, height: 560 };
}

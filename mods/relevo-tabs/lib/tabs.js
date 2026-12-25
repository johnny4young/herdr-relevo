// Pure helpers for relevo-tabs: layout tree lookup, tab labels, drag-reorder guards and macOS traffic-light padding.

export function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export function tabProgram(tab, panes) {
  return panes.find((p) => p.tab === tab.id && p.program?.agent)?.program
    ?? panes.find((p) => p.tab === tab.id)?.program
    ?? null;
}

export function tabLabel(tab, panes, program = tabProgram(tab, panes)) {
  const name = /^tb\d+$/.test(tab.name ?? "") ? program?.name ?? "Terminal" : tab.name;
  return tab.zoomed ? `${name} Z` : name;
}

// True when a tab's terminal is an idle shell left behind after a Claude session exited cleanly.
export function isTabExitedAgent(tab, panes, termByAddr) {
  if (!tab || tab.status === "working" || tab.status === "blocked") return false;
  const tabPanes = (panes ?? []).filter((p) => p.tab === tab.id && p.terminal);
  if (!tabPanes.length) return false;
  return tabPanes.every((p) => {
    const k = termByAddr?.get(p.terminal);
    if (!k || k.state !== "live" || !k.labels?.["agent.ended"]) return false;
    const fg = k.foreground ?? null;
    return !(fg?.pid && fg.pid !== k.pid);
  });
}

export function dragMove(tabs, fromIndex, targetId) {
  if (fromIndex == null || fromIndex < 0 || fromIndex >= tabs.length) return null;
  const targetIndex = tabs.findIndex((x) => x.id === targetId);
  if (targetIndex === -1 || targetIndex === fromIndex) return null;
  return { id: tabs[fromIndex].id, index: targetIndex + 1 };
}

export function trafficLightsPadding(root, win, zoom) {
  if (win?.platform !== "macos" || win.titlebar !== "none" || win.fullscreen || !root?.traffic_lights) return 10;
  const sidebar = find(root, "sidebar");
  const z = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return Math.max(10, (root.traffic_lights[0] + 64) / z - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0));
}

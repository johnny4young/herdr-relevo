// Pure helpers for relevo-tabs: layout tree lookup, tab labels, CAO waiting status, drag-reorder guards and macOS traffic-light padding.
import { caoWait } from "./cao.js";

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

// True when all a tab holds is shells an ended Claude session left (`ended`: their addresses).
export function isTabEnded(tab, panes, ended) {
  const own = panes.filter((p) => p.tab === tab.id);
  return own.length > 0 && own.every((p) => ended.has(p.terminal));
}

// A resting CAO supervisor tab still waiting on live workers shows as working instead of done.
export function tabStatus(tab, panes = [], agents = [], terms = new Map(), contexts = null) {
  if (tab.status === "blocked" || tab.status === "working") return tab.status;
  const tabTerminals = new Set(panes.filter((p) => p.tab === tab.id).map((p) => p.terminal));
  const waiting = agents.some((a) => (a.tab === tab.id || tabTerminals.has(a.address)) && caoWait(a, terms, contexts?.[a.address]));
  return waiting ? "working" : tab.status;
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

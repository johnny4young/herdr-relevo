// Pure tab ordering, labeling, attention badge and layout helpers for the tab bar.

export function findNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export const activeSpace = (spaceList) => (spaceList ?? []).find((p) => p.active) ?? null;

export const shownTabs = (spaceList) => activeSpace(spaceList)?.tabs ?? [];

// First agent pane in the tab wins; otherwise the first pane in the tab.
export function tabProgram(tabId, paneList) {
  const ps = paneList ?? [];
  return ps.find((p) => p.tab === tabId && p.program?.agent)?.program ?? ps.find((p) => p.tab === tabId)?.program ?? null;
}

// Automatic tab names (`tb1`, `tb2`, ...) fall back to the running program or "Terminal".
export function tabBaseName(tab, program) {
  return /^tb\d+$/.test(tab?.name ?? "") ? program?.name ?? "Terminal" : (tab?.name ?? "");
}

export function tabLabel(tab, program) {
  const name = tabBaseName(tab, program);
  return tab?.zoomed ? `${name} Z` : name;
}

export function tabBadge(status) {
  if (status === "working") return { kind: "spinner", tone: "working" };
  if (status === "blocked" || status === "done") return { kind: "dot", tone: status };
  return null;
}

export function tabDescriptors(spaceList, paneList) {
  const shown = shownTabs(spaceList);
  return shown.map((tab, index) => {
    const program = tabProgram(tab.id, paneList);
    const name = tabBaseName(tab, program);
    return {
      id: tab.id,
      tab,
      index,
      program,
      name,
      label: tabLabel(tab, program),
      active: Boolean(tab.active),
      zoomed: Boolean(tab.zoomed),
      badge: tabBadge(tab.status),
      showClose: Boolean(tab.active),
    };
  });
}

// Resolves left mouse-up on tab `toIndex`: drag reorder when dropped onto a different tab, else select.
export function tabReleaseAction(fromIndex, toIndex, shown, allTabs = shown) {
  const target = shown[toIndex];
  if (!target) return null;
  if (fromIndex !== null && fromIndex !== undefined && fromIndex !== toIndex && shown[fromIndex]) {
    const dest = allTabs.findIndex((x) => x.id === target.id);
    if (dest !== -1) {
      return { command: "tab.move", args: { id: shown[fromIndex].id, index: dest + 1 } };
    }
  }
  return { command: "tab.select", args: { id: target.id } };
}

export function tabWheelAction(deltaY) {
  if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 1) return null;
  return deltaY > 0 ? "tab.prev" : "tab.next";
}

// Old saved rails and a dragged-narrow sidebar can be smaller than the window buttons.
export function computeLightsPadding({ windowInfo, root, sidebar, zoom = 1 }) {
  if (windowInfo?.platform === "macos" && windowInfo.titlebar === "none" && !windowInfo.fullscreen && root?.traffic_lights) {
    return Math.max(10, (root.traffic_lights[0] + 64) / zoom - (sidebar?.hidden ? 0 : sidebar?.size?.px ?? 0));
  }
  return 10;
}

export function isPanelActive(id, panel, body) {
  return Boolean(panel && !panel.hidden && body?.active === id);
}

export function visiblePanels(enabled, root) {
  const list = enabled ?? ["files", "changes"];
  return {
    files: list.includes("files") && !findNode(root, "files")?.hidden,
    changes: list.includes("changes"),
  };
}

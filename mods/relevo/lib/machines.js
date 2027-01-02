// Another machine's terminals and agents have addresses like `vps/t7` or `core:c2/t7`; this computer's have none.
export const machineOf = (address) => (String(address ?? "").includes("/") ? String(address).split("/")[0] : null);

export const isRemoteMachine = (m) => Boolean(m && typeof m.name === "string" && m.name.length > 0);

export const isNetworkMachine = (m) => Boolean(
  m?.network
  || (typeof m?.route_id === "string" && m.route_id.startsWith("net:"))
  || (typeof m?.target === "string" && m.target.startsWith("net:")),
);

const MACHINE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export const isMachineName = (value) => typeof value === "string" && MACHINE_NAME.test(value);

export const machineSelector = (m) => (
  (typeof m?.route_id === "string" && m.route_id)
  || (typeof m?.id === "string" && m.id)
  || (typeof m?.name === "string" && m.name)
  || ""
);

export const machineKeys = (m) => {
  const keys = [];
  for (const k of [m?.name, m?.route_id]) {
    if (typeof k === "string" && k && !keys.includes(k)) keys.push(k);
  }
  return keys;
};

export const machineAway = (awayMap, id) => (
  awayMap && typeof id === "string" && id && Object.hasOwn(awayMap, id) ? awayMap[id] ?? null : null
);

// Spaces' machine colors, shared across mods so every panel gives a machine one color and human name.
const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a" };
const MACHINE_COLORS = ["ansi5", "ansi6", "ansi3", "ansi2", "ansi4"];
export function machineLook(id, list = [], awayMap = null) {
  const others = (list ?? []).filter(isRemoteMachine);
  const key = typeof id === "string" && id ? id : "";
  let at = -1;
  if (key) {
    at = others.findIndex((m) => m.route_id === key);
    if (at < 0) at = others.findIndex((m) => m.name === key);
    if (at < 0) at = others.findIndex((m) => m.id === key);
  }
  const directAway = machineAway(awayMap, key);
  let away;
  if (at >= 0) {
    away = others[at].layout === "unavailable";
  } else if (typeof directAway?.name === "string" && directAway.name) {
    const matches = [];
    for (let j = 0; j < others.length; j++) if (others[j].name === directAway.name) matches.push(j);
    if (matches.length) at = matches[0];
    away = matches.length === 1 ? others[at].layout === "unavailable" : Boolean(directAway);
  } else {
    away = Boolean(directAway);
  }
  const matched = at >= 0 ? others[at] : null;
  const i = at >= 0 ? at : [...String(id)].reduce((n, c) => n + c.charCodeAt(0), 0);
  const name = matched?.name || (typeof directAway?.name === "string" && directAway.name) || id;
  return { name, color: MARK[MACHINE_COLORS[i % MACHINE_COLORS.length]], away };
}

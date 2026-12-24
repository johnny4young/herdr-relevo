// The theme with its quiet inks raised until they can be read: Herdr's themes don't promise a contrast for them.
import { theme as herdrTheme } from "herdr";

const HEX = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i;
const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function luminance(rgb) {
  const [r, g, b] = rgb.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// WCAG's contrast ratio, 1 to 21.
const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
export const contrast = (a, b) => ratio(luminance(channels(a)), luminance(channels(b)));

// What text sits on; a selected row is the hardest to read on.
const SURFACES = ["background", "chrome", "surface", "raised", "hover", "selected"];
// 4.5 is WCAG AA for text this size. `muted` stays a step above `dim`.
const LEAST = { dim: 4.5, muted: 5.3 };
const STEPS = 40;

// The first mix of `ink` toward `toward` with `least` contrast on every surface; `toward` itself if none has it.
export function raise(ink, toward, surfaces, least) {
  const from = channels(ink), to = channels(toward), under = surfaces.map((s) => luminance(channels(s)));
  for (let i = 0; i < STEPS; i++) {
    const mix = from.map((v, k) => Math.round(v + (to[k] - v) * i / STEPS)), lum = luminance(mix);
    if (under.every((u) => ratio(lum, u) >= least)) return i ? `#${mix.map((v) => v.toString(16).padStart(2, "0")).join("")}` : ink;
  }
  return toward;
}

let last = { key: null, inks: {} };

// `t` with `dim` and `muted` readable; every other color is the theme's.
export function readable(t) {
  const key = ["foreground", ...Object.keys(LEAST), ...SURFACES].map((name) => t[name]).join();
  if (key !== last.key) {
    const surfaces = SURFACES.map((name) => t[name]).filter((c) => HEX.test(c)), inks = {};
    for (const [name, least] of Object.entries(LEAST)) {
      inks[name] = HEX.test(t[name]) && HEX.test(t.foreground) ? raise(t[name], t.foreground, surfaces, least) : t[name];
    }
    last = { key, inks };
  }
  return Object.assign(Object.create(t), last.inks);
}

export const theme = () => readable(herdrTheme());

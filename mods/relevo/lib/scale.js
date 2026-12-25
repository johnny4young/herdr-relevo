// Sizes by role, so a control measures the same wherever it is drawn. Menu rows copy Herdr's own menus.
export const RADIUS = { chip: 4, control: 6, menu: 7, block: 8, panel: 10 };
export const TEXT = { small: 11, body: 13, title: 15 };
export const CONTROL = { sm: 24, md: 28, lg: 32 };
export const MENU = { pad: 5, row: 31, px: 8, gap: 9 };
// A palette is a search field over a list; a dialog is a form.
export const PALETTE = { pad: 12, gap: 8 };
export const DIALOG = { pad: 16, gap: 12 };

// How long a change takes: the answer to a press, a small change, a move across a panel.
export const MOTION = { fast: 120, base: 160, slow: 220 };

// Marks and micro charts keep radii up to 3; a round shape is `rounded_full`.
export const inRadiusScale = (px) => px <= 3 || Object.values(RADIUS).includes(px);
export const inTextScale = (px) => Object.values(TEXT).includes(px);

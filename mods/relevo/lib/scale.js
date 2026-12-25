// Sizes by role, so a control measures the same wherever it is drawn. Menu rows copy Herdr's own menus.
export const RADIUS = { chip: 4, control: 6, menu: 7, block: 8, panel: 10 };
export const TEXT = { small: 11, body: 13, title: 15 };
export const CONTROL = { sm: 24, md: 28, lg: 32 };
export const MENU = { pad: 5, row: 31, px: 8, gap: 9 };
// A palette is a search field over a list; a dialog is a form.
export const PALETTE = { pad: 12, gap: 8 };
export const DIALOG = { pad: 16, gap: 12 };
// A hover card: a few facts beside what the pointer rests on.
export const CARD = { w: 280, pad: 10, gap: 6, label: 56 };

// How long a change takes: the answer to a press, a small change, a move across a panel.
export const MOTION = { fast: 120, base: 160, slow: 220 };

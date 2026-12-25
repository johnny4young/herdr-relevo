import { div } from "gpui-kit";
import { h_flex, v_flex, Button, Checkbox, HoverCard, ScrollHandle } from "gpui-base";
import { taskBag } from "./tasks.js";
import { CARD, CONTROL, DIALOG, MENU, MOTION, PALETTE, RADIUS, TEXT } from "./scale.js";

// A change eases out; Herdr runs it natively and skips it when the system reduces motion.
export const ease = (ms = MOTION.base) => ({ duration: ms, easing: "ease-out" });

// What a clickable row shows under the pointer and while pressed.
export const lit = (t) => (el) => el.hover((s) => s.bg(t.hover)).active((s) => s.bg(t.selected));

// A control inside such a row tints see-through instead, so it stands out where the row takes those colors.
const seeThrough = (color) => [`${color}1f`, `${color}33`];
export const litInRow = (t) => (el) => {
  const [over, down] = seeThrough(t.accent);
  return el.hover((s) => s.bg(over)).active((s) => s.bg(down));
};

// Content that fades in as it opens. Shut, it stays in the tree empty and clear, so the fade has a start.
export function reveal(id, open, fill) {
  const el = v_flex().id(id).opacity(open ? 1 : 0).transition("opacity", ease());
  return open ? fill(el) : el.absolute();
}

// A key as a small cap, the same in a row, a menu and a tooltip's neighbour.
export const keyCap = (t, label, { tone = null, font = null } = {}) => div().min_w(17).h(17).px(4).flex().flex_none().items_center().justify_center()
  .rounded(RADIUS.chip).border_1().border_b(2).border_color(tone ?? t.border).bg(t.background).text_size(TEXT.small).text_color(tone ?? t.muted)
  .when(Boolean(font), (el) => el.font_family(font)).child(label);

// A tooltip names the key that does the same, after a dot; a tip that already ends with it is left alone.
export const tipKey = (tip, key) => (!key || !tip || tip.endsWith(` · ${key}`) ? tip : `${tip} · ${key}`);

const SIZES = {
  sm: { h: CONTROL.sm, px: 7, text: TEXT.small },
  md: { h: CONTROL.md, px: 9, text: TEXT.body },
  lg: { h: CONTROL.lg, px: 12, text: TEXT.body },
};

const FILLED = { go: "blocked", accent: "accent" };
export const isFilled = (kind) => kind === "solid" || Boolean(FILLED[kind]);
// One filled button per group: the first kind that asks for a fill keeps it, a later one is outlined.
export function oneFill() {
  let taken = false;
  return (kind) => {
    if (!isFilled(kind)) return kind;
    if (taken) return "outline";
    taken = true;
    return kind;
  };
}
// The words of a label, with its tip; a label of icons alone is read as its tip.
function spoken(label, tip, id) {
  const words = (Array.isArray(label) ? label : [label]).filter((part) => typeof part === "string").join(" ");
  return words ? (tip ? `${words}. ${tip}` : words) : tip ?? id;
}

// kind: "outline" (default), "solid", "go" (the one action of a row that waits on you), "accent", "ghost" (no frame until hovered or selected) or "danger". A disabled button keeps its place and ignores clicks.
export function button(t, id, label, onClick, { kind = "outline", size = "md", tip = null, disabled = false, selected = false, accessibleLabel = null, inRow = false } = {}) {
  const s = SIZES[size];
  const [over, down] = inRow ? seeThrough(kind === "danger" ? t.blocked : t.accent) : [t.hover, t.selected];
  const quiet = size === "sm" ? t.muted : t.foreground;
  return Button.new(id).id(id).h(s.h).px(s.px).flex_none().flex().items_center().gap(5).rounded(RADIUS.control).text_size(s.text)
    .disabled(disabled).selected(selected).tab_index(0).tab_stop(!disabled)
    .accessibility_label(accessibleLabel ?? spoken(label, tip, id))
    .focus((el) => el.border_2().border_color(t.accent))
    .when(disabled, (el) => el.bg(t.raised).text_color(t.dim))
    .when(!disabled && kind === "solid", (el) => el.bg(t.solid).text_color(t.solid_foreground).cursor_pointer())
    .when(!disabled && Boolean(FILLED[kind]), (el) => el.bg(t[FILLED[kind]]).text_color(t.solid_foreground).font_semibold().cursor_pointer())
    // A filled button keeps its color: it dims a little under the pointer and more while pressed.
    .when(!disabled && isFilled(kind), (el) => el.hover((st) => st.opacity(0.92)).active((st) => st.opacity(0.8)))
    .when(!disabled && kind === "outline", (el) => el.border_1().border_color(t.border).text_color(quiet).cursor_pointer()
      .hover((st) => st.bg(over).text_color(t.foreground)).active((st) => st.bg(down)))
    .when(!disabled && kind === "outline" && selected, (el) => el.bg(t.selected).border_color(t.accent).text_color(t.foreground))
    .when(!disabled && kind === "ghost", (el) => el.text_color(selected ? t.foreground : quiet).cursor_pointer()
      .when(selected, (g) => g.bg(t.selected)).hover((st) => st.bg(over).text_color(t.foreground)).active((st) => st.bg(down)))
    .when(!disabled && kind === "danger", (el) => el.border_1().border_color(t.blocked).text_color(t.blocked).cursor_pointer()
      .hover((st) => st.bg(over)).active((st) => st.bg(down)))
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .when(!disabled, (el) => el.on_click((_e, cx) => {
      cx.stop_propagation();
      onClick(cx);
    }))
    .children(Array.isArray(label) ? label : [label]);
}

// The box of a checkbox, drawn the same wherever something is ticked.
export const checkMark = (t, on, tick) => div().size(14).flex().flex_none().items_center().justify_center().rounded(3).border_1()
  .border_color(on ? t.accent : t.dim).when(on, (el) => el.bg(t.accent).child(tick));

// A checkbox Herdr knows as one: a click or Space toggles it and a screen reader hears its state. `tick` is the mark inside the box.
// It takes no tooltip of its own, so one goes on a frame around it.
export function check(t, id, on, onChange, { tick, label = null, spoken: words = null, tip = null, disabled = false, inRow = false } = {}) {
  const [over, down] = inRow ? seeThrough(t.accent) : [t.hover, t.selected];
  const box = Checkbox.new(id).checked(on).disabled(disabled).tab_index(0).tab_stop(!disabled)
    .accessibility_label(words ?? (typeof label === "string" ? label : id))
    .h(CONTROL.sm).px(5).gap(6).flex().flex_none().items_center().rounded(RADIUS.control).text_size(TEXT.small).text_color(disabled ? t.dim : t.muted)
    .focus((el) => el.border_2().border_color(t.accent))
    .when(disabled, (el) => el.opacity(0.5))
    .when(!disabled, (el) => el.cursor_pointer().hover((s) => s.bg(over).text_color(t.foreground)).active((s) => s.bg(down))
      .on_change((next, cx) => {
        cx.stop_propagation();
        onChange(next, cx);
      }))
    .child(checkMark(t, on, tick))
    .when(Boolean(label), (el) => el.child(label));
  return tip ? div().id(`${id}-frame`).flex_none().tooltip(tip).child(box) : box;
}

// Where content will be once it is read: a grey bar that breathes. Herdr runs the pulse natively, only while drawn.
export const skeleton = (t, w, { h = 8, tone = null } = {}) => div().w(w).h(h).flex_none().rounded(RADIUS.chip).bg(tone ?? t.border)
  .loop("opacity", { from: 1, to: 0.45, period: 1400 });

// The rows a list will have, as bars: one [name, detail] pair of widths for each.
export const skeletonRows = (t, id, rows, { h = 28 } = {}) => rows.map(([a, b], i) => h_flex().id(`${id}-${i}`).h(h).px(8).gap(8).flex_none().items_center()
  .child(skeleton(t, a)).when(Boolean(b), (el) => el.child(skeleton(t, b, { tone: t.hover }))));

// A screen with nothing in it: a mark, what is missing in a few words, and at most one way on.
export function emptyState(t, id, words, { mark = null, action = null } = {}) {
  return v_flex().id(id).role("status").flex_1().w_full().p(DIALOG.pad).gap(10).items_center().justify_center()
    .when(Boolean(mark), (el) => el.child(div().size(34).flex().flex_none().items_center().justify_center().rounded_full().bg(t.background).border_1().border_color(t.border).child(mark)))
    .child(div().text_size(TEXT.body).text_color(t.muted).child(words))
    .when(Boolean(action), (el) => el.child(action));
}

// What an overlay draws inside Herdr's frame. kind: "menu", "palette", "dialog", or "page" (its own header, body and footer).
const SURFACES = { menu: { pad: MENU.pad, gap: 0 }, palette: PALETTE, dialog: DIALOG, page: { pad: 0, gap: 0 } };
export function surface(t, id, kind = "dialog") {
  const { pad, gap } = SURFACES[kind];
  return v_flex().id(id).w_full().p(pad).gap(gap).bg(t.popover ?? t.surface).text_color(t.foreground).text_size(TEXT.body);
}

// One menu row: an icon, the label, then a dim note and its key at the far edge. `label` may be elements, read as `spoken`.
// `at` is the row the arrow keys are on; it looks like the row under the pointer.
export function menuItem(t, id, label, onClick, { icon = null, note = null, keys = null, danger = false, selected = false, at = false, disabled = false, tip = null, spoken: words = null } = {}) {
  const said = [words ?? (typeof label === "string" ? label : id), keys].filter(Boolean).join(", ");
  return Button.new(id).id(id).tab_index(0).tab_stop(!disabled).disabled(disabled).selected(selected)
    .accessibility_label(typeof note === "string" ? `${said}. ${note}` : said)
    .focus((el) => el.border_2().border_color(t.accent))
    .h(MENU.row).px(MENU.px).gap(MENU.gap).flex().flex_none().items_center().rounded(RADIUS.menu)
    .text_size(TEXT.body).text_color(disabled ? t.dim : danger ? t.blocked : t.foreground)
    .when(selected, (el) => el.bg(t.selected))
    .when(at, (el) => el.bg(t.hover))
    .when(!disabled, (el) => el.cursor_pointer().map(lit(t)).on_click((_e, cx) => {
      cx.stop_propagation();
      onClick(cx);
    }))
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .when(Boolean(icon), (el) => el.child(icon))
    .child(typeof label === "string" ? div().flex_1().min_w(0).truncate().child(label) : h_flex().flex_1().min_w(0).gap(6).items_center().children(label))
    .when(Boolean(note), (el) => el.child(typeof note === "string" ? div().flex_none().text_size(TEXT.small).text_color(t.dim).child(note) : note))
    .when(Boolean(keys), (el) => el.child(keyCap(t, keys)));
}

// The dim line that says what a menu is for.
export const menuTitle = (t, id, text) => div().id(id).px(MENU.px).pt(4).pb(6).truncate().text_size(TEXT.small).text_color(t.dim).child(text);
export const menuSeparator = (t) => div().h(1).mx(7).my(4).flex_none().bg(t.border);

// A menu takes the keyboard as it opens; asked twice, because a popup can take focus after its first frame.
export function menuFocus(view, cx) {
  view.menuHandle = cx.focus_handle();
  view.menuAt = null;
  view.menuScroll = ScrollHandle.new();
  view.menuHandle.focus();
  return cx.timer.after(300, () => {
    if (view.menuAt === null) view.menuHandle.focus();
  });
}

// A menu's rows from a list: a row ({ id, label, run, … as menuItem takes }), "-" for a separator, { el } for anything else.
// ↑ and ↓ walk the rows that act and Enter runs the one they are on, kept by id: a menu can sort itself once it has read more. `keys` puts that on the element that holds the rows.
export function menuNav(t, view, items) {
  const rows = items.filter(Boolean), live = rows.filter((r) => r.run && !r.disabled);
  const handle = view.menuHandle, at = live.findIndex((r) => r.id === view.menuAt);
  const onKey = (e, cx) => {
    const step = { down: 1, up: -1 }[e.key];
    if (step && live.length) {
      cx.stop_propagation();
      view.menuAt = live[at < 0 ? (step > 0 ? 0 : live.length - 1) : (at + step + live.length) % live.length].id;
      handle.focus();
      return cx.notify();
    }
    // On a row that holds the focus, Enter is that row's.
    if (e.key === "enter" && live[at] && handle.is_focused()) {
      cx.stop_propagation();
      if (!e.is_held) live[at].run(cx);
    }
  };
  return {
    at: at < 0 ? -1 : rows.indexOf(live[at]),
    els: rows.map((r) => (r === "-" ? menuSeparator(t) : r.el ?? menuItem(t, r.id, r.label, r.run ?? (() => {}), { ...r, at: at >= 0 && r === live[at] }))),
    keys: (el) => (handle ? el.track_focus(handle).on_key_down(onKey) : el),
  };
}

// Rows under a ceiling, scrolled to the lit one, `at`, when it changes. `view.menuScroll` is made in init, as Herdr asks.
export function menuList(view, id, els, at, max) {
  const scroll = view.menuScroll;
  if (scroll && view.menuShown !== at) {
    view.menuShown = at;
    if (at >= 0 && at < els.length) scroll.scroll_to_item(at);
  }
  return v_flex().id(id).max_h(max).overflow_y_scrollbar().when(Boolean(scroll), (el) => el.track_scroll(scroll)).children(els);
}

// One menu: the surface, its rows and their keys.
export function menu(t, view, id, items) {
  const nav = menuNav(t, view, items);
  return surface(t, id, "menu").map(nav.keys).children(nav.els);
}

// What rests on a trigger for a moment: a card beside it, where a tooltip would only fit a line.
// side: "right" or "left" of the trigger, or "below". The card stays while the pointer is on it.
const SIDES = { right: "left_center", left: "right_center", below: "top_left" };
export function hoverCard(t, id, trigger, lines, { side = "right", width = CARD.w, onHover = null } = {}) {
  const shown = lines.filter(Boolean), card = HoverCard.new(id).anchor(SIDES[side]).open_delay(450).close_delay(150).trigger(onHover ? trigger.on_hover(onHover) : trigger);
  if (!shown.length) return card;
  // The gap is inside the card's own frame, so the pointer can cross it without the card closing.
  return card.content(v_flex().id(`${id}-card`).w(width).p(CARD.pad).gap(CARD.gap).rounded(RADIUS.block).border_1().border_color(t.border)
    .bg(t.popover ?? t.surface).text_color(t.foreground).text_size(TEXT.small).shadow_md()
    .map((el) => (side === "right" ? el.ml(6) : side === "left" ? el.mr(6) : el.mt(4)))
    .children(shown));
}

// In a long list, a card is built only for the row the pointer rested on: one redraw per rest, none while it sweeps past.
export function restingCard(view, id, lines) {
  return {
    lines: view.cardFor === id ? lines() : [],
    // The next row can report its enter before this one reports its leave, which must not cancel that row's rest.
    onHover: (on, cx) => {
      if (!on && view.cardRest !== id) return;
      view.cardRest = on ? id : null;
      taskBag(view).replace("card", on && view.cardFor !== id ? cx.timer.after(250, (cx) => {
        view.cardFor = id;
        cx.notify();
      }) : null);
    },
  };
}

// A card's lines: its name, a fact as a dim label and its value, and a key that acts on it.
export const cardTitle = (title, mark = null) => h_flex().gap(6).items_center().min_w(0)
  .when(Boolean(mark), (el) => el.child(mark))
  .child(div().flex_1().min_w(0).font_semibold().text_size(TEXT.body).child(title));
export const cardFact = (t, label, value) => h_flex().gap(8).items_start().min_w(0)
  .child(div().w(CARD.label).flex_none().text_color(t.dim).child(label))
  .child(typeof value === "string" ? div().flex_1().min_w(0).child(value) : value);
export const cardKey = (t, words, key) => h_flex().gap(6).items_center().pt(2).text_color(t.muted)
  .child(div().flex_1().min_w(0).truncate().child(words)).child(keyCap(t, key));

// An overlay's name; a dialog puts a dim note after it, a page puts it in a header bar over its body.
export const titleText = (title) => div().min_w(0).truncate().font_semibold().text_size(TEXT.title).child(title);
export const dialogHeader = (t) => h_flex().h(44).flex_none().px(DIALOG.pad).gap(8).items_center().border_b(1).border_color(t.border);
export const dialogTitle = (t, title, note = null) => h_flex().gap(8).items_center().flex_none()
  .child(titleText(title))
  .when(Boolean(note), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(TEXT.small).text_color(t.dim).child(note)));

// The frame of a text field: accent while it is the one being typed in, red when its value is refused.
export const fieldFrame = (t, el, { error = false, quiet = false } = {}) => el.h(CONTROL.lg).px(10).items_center().rounded(RADIUS.control)
  .border(1).border_color(error ? t.blocked : quiet ? t.border : t.accent).bg(t.background);

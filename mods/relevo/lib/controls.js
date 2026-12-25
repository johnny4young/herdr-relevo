import { div } from "gpui-kit";
import { h_flex, v_flex, Button } from "gpui-base";
import { CONTROL, DIALOG, MENU, MOTION, PALETTE, RADIUS, TEXT } from "./scale.js";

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

const SIZES = {
  sm: { h: CONTROL.sm, px: 7, text: TEXT.small },
  md: { h: CONTROL.md, px: 9, text: TEXT.body },
  lg: { h: CONTROL.lg, px: 12, text: TEXT.body },
};

const FILLED = { go: "blocked", accent: "accent" };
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
    .when(!disabled && (kind === "solid" || Boolean(FILLED[kind])), (el) => el.hover((st) => st.opacity(0.92)).active((st) => st.opacity(0.8)))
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

// What an overlay draws inside Herdr's frame. kind: "menu", "palette", "dialog", or "page" (its own header, body and footer).
const SURFACES = { menu: { pad: MENU.pad, gap: 0 }, palette: PALETTE, dialog: DIALOG, page: { pad: 0, gap: 0 } };
export function surface(t, id, kind = "dialog") {
  const { pad, gap } = SURFACES[kind];
  return v_flex().id(id).w_full().p(pad).gap(gap).bg(t.popover ?? t.surface).text_color(t.foreground).text_size(TEXT.body);
}

// One menu row: an icon, the label, then a dim note or shortcut at the far edge. `label` may be elements, read as `spoken`.
export function menuItem(t, id, label, onClick, { icon = null, note = null, danger = false, selected = false, disabled = false, tip = null, spoken: words = null } = {}) {
  const said = words ?? (typeof label === "string" ? label : id);
  return Button.new(id).id(id).tab_index(0).tab_stop(!disabled).disabled(disabled).selected(selected)
    .accessibility_label(typeof note === "string" ? `${said}. ${note}` : said)
    .focus((el) => el.border_2().border_color(t.accent))
    .h(MENU.row).px(MENU.px).gap(MENU.gap).flex().flex_none().items_center().rounded(RADIUS.menu)
    .text_size(TEXT.body).text_color(disabled ? t.dim : danger ? t.blocked : t.foreground)
    .when(selected, (el) => el.bg(t.selected))
    .when(!disabled, (el) => el.cursor_pointer().map(lit(t)).on_click((_e, cx) => {
      cx.stop_propagation();
      onClick(cx);
    }))
    .when(Boolean(tip), (el) => el.tooltip(tip))
    .when(Boolean(icon), (el) => el.child(icon))
    .child(typeof label === "string" ? div().flex_1().min_w(0).truncate().child(label) : h_flex().flex_1().min_w(0).gap(6).items_center().children(label))
    .when(Boolean(note), (el) => el.child(typeof note === "string" ? div().flex_none().text_size(TEXT.small).text_color(t.dim).child(note) : note));
}

// The dim line that says what a menu is for.
export const menuTitle = (t, id, text) => div().id(id).px(MENU.px).pt(4).pb(6).truncate().text_size(TEXT.small).text_color(t.dim).child(text);
export const menuSeparator = (t) => div().h(1).mx(7).my(4).flex_none().bg(t.border);

// An overlay's name; a dialog puts a dim note after it, a page puts it in a header bar over its body.
export const titleText = (title) => div().min_w(0).truncate().font_semibold().text_size(TEXT.title).child(title);
export const dialogHeader = (t) => h_flex().h(44).flex_none().px(DIALOG.pad).gap(8).items_center().border_b(1).border_color(t.border);
export const dialogTitle = (t, title, note = null) => h_flex().gap(8).items_center().flex_none()
  .child(titleText(title))
  .when(Boolean(note), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(TEXT.small).text_color(t.dim).child(note)));

// The frame of a text field: accent while it is the one being typed in, red when its value is refused.
export const fieldFrame = (t, el, { error = false, quiet = false } = {}) => el.h(CONTROL.lg).px(10).items_center().rounded(RADIUS.control)
  .border(1).border_color(error ? t.blocked : quiet ? t.border : t.accent).bg(t.background);

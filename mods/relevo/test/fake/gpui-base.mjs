import { element } from "./ui.mjs";

export const h_flex = () => element("h_flex");
export const v_flex = () => element("v_flex");
export const Button = { new: (id) => element("button").id(id) };
export const Checkbox = { new: (id) => element("checkbox").id(id) };
export const HoverCard = { new: (id) => element("hovercard").id(id) };
// `shown` lists the rows it was asked to reveal.
export const ScrollHandle = { new: () => ({ shown: [], scroll_to_item(at) { this.shown.push(at); } }) };
export const Scrollbar = { vertical: () => element("scrollbar"), horizontal: () => element("scrollbar") };

const field = (options = {}) => {
  let value = options.value ?? "";
  let masked = Boolean(options.masked);
  let isFocused = false;
  const listeners = [];
  const state = {
    blurs: 0,
    focused: () => isFocused,
    value: () => value, set_value(next) { value = next; }, set_masked(next) { masked = Boolean(next); }, is_masked: () => masked,
    on(name, fn) { listeners.push([name, fn]); },
    focus() { isFocused = true; },
    blur() { isFocused = false; state.blurs++; },
    release() {},
    type(next, cx) { value = next; listeners.filter(([name]) => name === "change").forEach(([, fn]) => fn({}, cx)); },
    submit(event, cx) { listeners.filter(([name]) => name === "submit").forEach(([, fn]) => fn(event, cx)); },
  };
  return state;
};
export const InputState = { new: field };
export const TextareaState = { new: field };
export const EditorState = { new: field };
export const Input = { new: () => element("input") };
export const Textarea = { new: () => element("textarea") };
export const Editor = { new: () => element("editor") };
export const TextView = { markdown: (id, text) => element("textview").id(id).child(text), html: (id, text) => element("textview").id(id).child(text) };

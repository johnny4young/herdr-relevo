// The page works without this file: it swaps a picture's theme, copies the install commands and passes the relay's pulse.

// Theme: one picture, three of Herdr's palettes.
const turns = document.getElementById("turns");
for (const button of document.querySelectorAll(".themes button[data-shot]")) {
  button.addEventListener("click", () => {
    for (const other of button.parentElement.querySelectorAll("button")) other.setAttribute("aria-pressed", String(other === button));
    // The picture on show stays until the next one has loaded.
    const next = new Image();
    next.onload = () => { if (button.getAttribute("aria-pressed") === "true") turns.src = next.src; };
    next.src = button.dataset.shot;
  });
}

// Install methods: switch between Homebrew, release installer and clone commands.
const copyButton = document.getElementById("install-copy");
for (const button of document.querySelectorAll(".install-tabs button[data-target]")) {
  button.addEventListener("click", () => {
    const group = button.parentElement;
    for (const other of group.querySelectorAll("button[data-target]")) {
      const on = other === button;
      other.setAttribute("aria-pressed", String(on));
      const panel = document.getElementById(other.getAttribute("aria-controls"));
      if (panel) panel.hidden = !on;
    }
    if (copyButton) copyButton.setAttribute("commandfor", button.dataset.target);
  });
}

// Nav: the link of the section on screen is marked.
const links = new Map([...document.querySelectorAll(".nav__links a")].map((a) => [a.hash.slice(1), a]));
const spy = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting) for (const [id, a] of links) id === target.id ? a.setAttribute("aria-current", "true") : a.removeAttribute("aria-current");
    else links.get(target.id)?.removeAttribute("aria-current");
  }
}, { rootMargin: "-45% 0px -45% 0px" });
for (const section of document.querySelectorAll("main > section")) spy.observe(section);

// Copy: the bubble beside the button is the live region, so both outcomes are seen and announced.
const timers = new WeakMap();
let said = "";
function report(button, ok) {
  const tip = button.nextElementSibling;
  clearTimeout(timers.get(button));
  button.removeAttribute("data-copied");
  button.removeAttribute("data-failed");
  // VoiceOver skips a message equal to the last one: a no-break space makes it new.
  let words = ok ? "Copied" : "Copy failed";
  if (words === said) words += "\u00A0";
  said = words;
  tip.textContent = "";
  button.setAttribute(ok ? "data-copied" : "data-failed", "");
  requestAnimationFrame(() => { tip.textContent = words; });
  timers.set(button, setTimeout(() => {
    button.removeAttribute("data-copied");
    button.removeAttribute("data-failed");
    tip.textContent = "";
  }, 2000));
}
async function copy(button, target) {
  const text = target.innerText.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    report(button, true);
  } catch {
    report(button, false);
  }
}
// One of the two paths, so a click never copies twice.
if ("CommandEvent" in window) {
  document.addEventListener("command", (event) => {
    if (event.command === "--copy") copy(event.source, event.target);
  }, true);
} else {
  document.addEventListener("click", (event) => {
    const button = event.target.closest('button[command="--copy"]');
    const target = button && document.getElementById(button.getAttribute("commandfor"));
    if (target) copy(button, target);
  });
}

// Relay: the pulse passes three times when the diagram comes into view, and again under the pointer.
const relay = document.getElementById("relay");
const pass = () => {
  relay.classList.remove("is-running");
  void relay.offsetWidth;
  relay.classList.add("is-running");
};
new IntersectionObserver((entries, watch) => {
  if (!entries.some((entry) => entry.isIntersecting)) return;
  pass();
  watch.disconnect();
}, { threshold: 0.8 }).observe(relay);
relay.addEventListener("pointerenter", pass);

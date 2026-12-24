// An agent whose turn ended with a question in its message, not in a dialog: the hook labels its terminal, and the
// question waits in a private file until the person answers (hooks/relevo-labels.sh).
import { ADDRESSED_LABEL } from "./addressed.js";

export const ASK_LABEL = "agent.ask";
export const QUESTIONS = ".local/state/relevo/questions";
export const ASKED = "asked you something";

const RESTING = new Set(["idle", "done"]);
export const asksInProse = (agent, labels) => RESTING.has(agent.status) && Boolean(labels?.[ASK_LABEL]);

// Whether ⌘J stops at it: a dialog, or a question you didn't mark addressed.
export const waitsForYou = (agent, labels) => agent.status === "blocked" || (asksInProse(agent, labels) && !labels[ADDRESSED_LABEL]);

// The question itself, out of the line it ends: what comes before it is context.
export function questionOf(line) {
  const text = String(line ?? "").trim();
  const sentences = text.split(/(?<=[.!?？][)"'”’»]*)\s+(?=[¿¡A-ZÁÉÍÓÚÑ"“«(])/);
  return [...sentences].reverse().find((s) => /[?？][)"'”’»*_`]*$/.test(s)) ?? text;
}

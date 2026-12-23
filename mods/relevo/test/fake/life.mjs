// Which task of which view a host call was made from, so its answer can stop with that view, as Herdr's does.
import { AsyncLocalStorage } from "node:async_hooks";

const running = new AsyncLocalStorage();

export const inTask = (stopped, body) => running.run(stopped, body);

// The host does the work either way; a task that stopped never hears about it, so nothing after its await runs.
export function hostCall(fn) {
  return (...args) => {
    const stopped = running.getStore(), answer = fn(...args);
    if (!stopped || typeof answer?.then !== "function") return answer;
    const gated = new Promise((resolve, reject) => {
      answer.then((value) => { if (!stopped()) resolve(value); }, (error) => { if (!stopped()) reject(error); });
    });
    if (answer.cancel) gated.cancel = answer.cancel;
    return gated;
  };
}

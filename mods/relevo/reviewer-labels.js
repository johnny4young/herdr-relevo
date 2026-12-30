// Takes back what a reviewer without hooks leaves on its terminal, whether or not its task is still followed.
import { exec } from "herdr";
import { staleReviewerLabels } from "./lib/agent-wait.js";

export async function clearReviewerLabels(agentsList, termsList) {
  const working = new Set(agentsList.filter((a) => a.status === "working").map((a) => a.address));
  await Promise.all(termsList.map(async (k) => {
    if (k.state !== "live" || !staleReviewerLabels(k, working.has(k.address)).length) return;
    // The list can hold a launch's new labels with the process that was there before it.
    const read = await exec("hc", ["get", k.address, "--json"]).catch(() => null);
    let now;
    try { now = JSON.parse(read.stdout); } catch { return; }
    const stale = staleReviewerLabels(now, now.status?.state === "working");
    if (stale.length) await exec("hc", ["label", k.address, ...stale.map((name) => `${name}=`)]).catch(() => null);
  }));
}

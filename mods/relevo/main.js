import { GOAL_MODE, GOAL_SCOPE } from "./inbox-goals.js";
import { GoalEditor, openGoal } from "./goals-editor.js";
import { View } from "gpui-kit";
import { PREVIEW_ROLES } from "./decision-preview.js";
import { SnapshotDetail, SnapshotBanner } from "./snapshot-preview.js";
import * as herdr from "herdr";
import { checking, props, nextCommand, run } from "herdr";
import { actionForTag, isRelevoTag } from "./lib/system-alerts.js";
import { withdrawTag } from "./alerts.js";
import { setSharedIfChanged } from "./shared-state.js";
import { Sidebar } from "./sidebar.js";
import { AccountStatus, openAccountStatus } from "./account-status.js";
import { Inbox } from "./inbox.js";
import { InboxButton, PanelToggle, landOnReviews, showPanel } from "./toolbar.js";
import { terminalAction } from "./terminals.js";
import { AccountMenu } from "./account-menu.js";
import { DeepReviewDialog } from "./deep-review-dialog.js";
import { PanelBar, FileFinder, CheckoutMenu, openFinder, openCheckoutsHere } from "./panelbar.js";
import { nextWaiting, openPR, respondPR, worktrees } from "./commands.js";
import { Handoff, openHandoff, handoffFrom, waitFrom, closeHandedOff, tellHandoff, tellHandoffs, copyMessage } from "./handoff.js";
import { ReviewDiff, openReview } from "./review.js";
import { loadKeys } from "./ui.js";
import { LedgerWeek, openWeek } from "./week.js";
import { Settings, openSettings } from "./settings.js";
import { focusInbox } from "./inbox-keys.js";
import { QuickReplies, openReplies } from "./replies.js";
import { SessionFinder, openSessions } from "./sessions.js";
import { UsageDialog, openUsage } from "./usage.js";
import { Workflow, openWorkflow } from "./workflow.js";
import { openBackgroundSession } from "./elsewhere.js";
import { openAgySession } from "./agy-watch.js";
import { pullDesktopSession } from "./inbox-desktop.js";
import { Dispatch, openDispatch } from "./dispatch.js";
import { WallHeader, openFleetWall } from "./fleet-wall.js";
import { nodeBin } from "./runtime-cli.js";
import { taskBag } from "./lib/tasks.js";
import { watchInUse } from "./lib/in-use.js";

const ROLES = {
  workflow: Workflow, "account-status": AccountStatus,
  "goal-editor": GoalEditor,
  accounts: Sidebar, inbox: Inbox, "inbox-button": InboxButton, "account-menu": AccountMenu, "deep-review": DeepReviewDialog,
  "panel-bar": PanelBar, "panel-toggle": PanelToggle, "find-file": FileFinder, "checkout-menu": CheckoutMenu,
  handoff: Handoff, "review-diff": ReviewDiff, "ledger-week": LedgerWeek, settings: Settings,
  "quick-replies": QuickReplies, sessions: SessionFinder, usage: UsageDialog,
  dispatch: Dispatch, "wall-header": WallHeader,
};

export default class Relevo extends View {
  init(_props, cx) {
    const role = props()?.role ?? "accounts";
    const snapshot = props()?.snapshotPreview === true;
    const preview = props()?.syntheticPreview === true || snapshot;
    this.syntheticPreview = preview;
    const Part = preview
      ? ({ inbox: Inbox, accounts: Sidebar, "inbox-button": InboxButton, "panel-toggle": PanelToggle, "panel-bar": PanelBar }[role] ??
        (snapshot ? ({ "snapshot-detail": SnapshotDetail }[role] ?? SnapshotBanner) : PREVIEW_ROLES[role] ?? PREVIEW_ROLES["preview-banner"]))
      : ROLES[role] ?? Sidebar;
    this.part = new Part();
    this.part.init?.(snapshot ? { ...props(), syntheticPreview: true } : props(), cx);
    // Preview roles never start account watchers, usage scans, or command listeners.
    if (preview) return;
    if (this.part.inUse) watchInUse(this, cx, () => this.part.inUse());
    // Known before a click that must start a process at once.
    nodeBin().catch(() => null);
    taskBag(this).track(cx.spawn(async (cx) => {
      await loadKeys();
      if (!taskBag(this).closed) cx.notify();
    }));
    // keys.json "relevo.<command>"; only the sidebar copy listens, so each runs once.
    if (role === "accounts" || (role === "account-status" && this.part.detail !== true)) {
      const tell = (cx) => taskBag(this).track(cx.spawn(async (cx) => { if (!checking()) await tellHandoffs(cx); }));
      tell(cx);
      taskBag(this).track(cx.timer.every(3600000, tell));
      taskBag(this).track(cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (taskBag(this).closed) return;
          this.command(cmd, cx);
        }
      }));
      if (typeof herdr.nextSystemNotificationClick === "function") {
        taskBag(this).track(cx.spawn(async (cx) => {
          for (;;) {
            let hit;
            try { hit = await herdr.nextSystemNotificationClick(); } catch { return; }
            if (taskBag(this).closed || hit == null) return;
            try { this.handleNotificationClick(hit.tag, cx); } catch {}
          }
        }));
      }
    }
  }

  handleNotificationClick(tag, cx) {
    if (this.syntheticPreview || typeof tag !== "string" || !tag) return;
    const action = actionForTag(tag);
    if (action || isRelevoTag(tag)) withdrawTag(tag);
    if (!action) return;
    if (action.name.startsWith("relevo.")) this.command(action.name.slice(7), cx);
    else run(action.name, action.args);
  }

  command(name, cx) {
    if (this.syntheticPreview) return;
    if (name === "goals") { setSharedIfChanged(GOAL_MODE, true); focusInbox(); }
    else if (name === "classic-inbox") { landOnReviews(); focusInbox(); }
    else if (name === "goal-new") openGoal();
    else if (name === "run-from-issue") openGoal(null, null, "decision", { fromIssue: true });
    else if (name.startsWith("goal-focus-")) { setSharedIfChanged(GOAL_MODE, true); setSharedIfChanged(GOAL_SCOPE, name.slice(11)); focusInbox(); }
    else if (name.startsWith("workflow-")) openWorkflow(name.slice(9));
    else if (name.startsWith("goal-")) openGoal(name.slice(5));
    else if (name === "find-file") openFinder();
    else if (name === "focus-next") this.part.cycleFocus(cx);
    else if (name === "next-waiting") nextWaiting();
    else if (name === "handoff") openHandoff();
    else if (name.startsWith("outcome-")) taskBag(this).track(cx.spawn(async (cx) => { await tellHandoff(name.slice(8), cx); }));
    else if (name.startsWith("copy-message-")) cx.spawn(async (cx) => { await copyMessage(name.slice(13), cx); });
    else if (name === "ledger-week") openWeek();
    else if (name === "checkouts") cx.spawn(async () => {
      await openCheckoutsHere();
    });
    else if (name === "settings") openSettings();
    else if (name === "usage") openUsage();
    else if (name === "account-usage") openAccountStatus();
    else if (name === "usage-scan") this.part.readTokens?.(cx);
    else if (name === "quick-reply") openReplies();
    else if (name === "sessions") cx.spawn(async () => { await openSessions(); });
    else if (name.startsWith("quick-reply-")) openReplies(name.slice(12));
    else if (name.startsWith("handoff-from-")) handoffFrom(name.slice(13));
    else if (name.startsWith("wait-from-")) cx.spawn(async () => { await waitFrom(name.slice(10)); });
    else if (name.startsWith("handoff-agent-")) openHandoff(name.slice(14));
    else if (name.startsWith("handoff-close-")) closeHandedOff(...name.slice(14).split(":"));
    else if (name === "review") cx.spawn(async () => { await openReview(); });
    else if (name === "open-pr") cx.spawn(async () => { await openPR(); });
    else if (name === "respond-pr") cx.spawn(async () => { await respondPR(); });
    else if (name === "dispatch") openDispatch();
    else if (name === "fleet-wall") openFleetWall();
    else if (name.startsWith("worktree-")) worktrees(name.slice(9));
    else if (name === "panel-inbox") focusInbox();
    else if (name.startsWith("reveal-")) { setSharedIfChanged(GOAL_MODE, false); focusInbox(name.slice(7)); }
    else if (name === "panel-reviews") { landOnReviews(); focusInbox(); }
    else if (name.startsWith("reviews-for-")) { landOnReviews(); focusInbox(null, name.slice(12)); }
    else if (name === "panel-runs") { setSharedIfChanged(GOAL_MODE, true); focusInbox(); }
    else if (name.startsWith("term-")) { const [action, ...rest] = name.slice(5).split("-"); terminalAction(action, rest.join("-")); }
    else if (name.startsWith("panel-")) showPanel(name.slice(6));
    else if (name.startsWith("launch-")) this.part.launch(name.slice(7));
    else if (name.startsWith("attach-bg-")) openBackgroundSession(name.slice(10));
    else if (name.startsWith("open-agy-")) openAgySession(name.slice(9));
    else if (name.startsWith("pull-desktop-")) pullDesktopSession(name.slice(13), cx);
    else if (name === "elsewhere-refresh") this.part.refreshElsewhere?.(cx);
    else if (name === "deep-review-start") this.part.takeDeepAsk?.(cx);
    else if (name === "run-start") this.part.takeRunStart?.(cx);
  }

  async close(cx) {
    taskBag(this).cancelAll();
    await this.part.close?.(cx);
  }

  render(cx) {
    return this.part.render(cx);
  }
}

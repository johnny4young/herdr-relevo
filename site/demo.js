// Interactive keyboard-driven relay demo for the landing page. Self-contained, no network calls.
(function () {
  "use strict";

  const LANES = [
    { id: "needs_me", label: "Needs me", glyph: "me" },
    { id: "in_flight", label: "In flight", glyph: "flight" },
    { id: "ready", label: "Ready", glyph: "ready" },
    { id: "maintenance", label: "Maintenance", glyph: "later" },
  ];

  function initialItems() {
    return [
      {
        id: "agent-question",
        lane: "needs_me",
        kind: "agent",
        repo: "acme/api-gateway",
        title: "api-gateway · ABC-142 rate limit",
        reason: "Which strategy should the rate limiter use?",
        age: "4m",
        choices: [
          { key: "1", label: "Token bucket", detail: "Smooth bursts, refills per client" },
          { key: "2", label: "Sliding window", detail: "Exact counts, more memory" },
          { key: "3", label: "Fixed window", detail: "Simplest counter per minute" },
        ],
        chosen: null,
      },
      {
        id: "run-result",
        lane: "needs_me",
        kind: "run",
        repo: "acme/billing",
        title: "billing · Verify ready-review queue",
        reason: "Writer + tests + Haiku approved",
        age: "12m",
        relaySteps: [
          { role: "Writer", detail: "Codex · 3 files (+64 −11)" },
          { role: "Tests", detail: "npm test · passed" },
          { role: "Reviewer", detail: "Haiku · approved, 1 note" },
          { role: "You", detail: "accept or ask" },
        ],
        diff: {
          file: "src/limiter/clock.ts",
          hunk: "@@ -0,0 +1,7 @@",
          lines: [
            { num: 1, text: "+export interface Clock { now(): number }" },
            { num: 2, text: "+" },
            { num: 3, text: "+// A clock tests can move by hand." },
            { num: 4, text: "+export function fixedClock(start = 0): Clock & { tick(ms: number): void } {", commented: true },
            { num: 5, text: "+  let at = start;", commented: true },
            { num: 6, text: "+  return { now: () => at, tick: (ms) => { at += ms; } };", commented: true },
            { num: 7, text: "+}" },
          ],
          commentRange: "L4–6",
          commentText: "Keep fixedClock in test/ only so production code cannot rely on a static clock.",
        },
      },
      {
        id: "working-agent",
        lane: "in_flight",
        kind: "agent",
        repo: "acme/docs",
        title: "docs · ABC-160 search",
        reason: "Editing src/search-index.ts",
        age: "6m",
        detail: "Working on feat/ABC-160-search. Nothing needed until it asks or finishes.",
      },
      {
        id: "ready-pr",
        lane: "ready",
        kind: "pr",
        number: 81,
        repo: "acme/billing",
        title: "billing #81 · Round invoices per line item",
        reason: "CI green · approved",
        age: "18m",
        branch: "feat/81 → main",
        checks: "CI passed · approved",
        changes: "+48 −12 in 3 files",
      },
      {
        id: "stale-worktree",
        lane: "maintenance",
        kind: "worktree",
        repo: "acme/web",
        title: "web · fix/checkout-retry",
        reason: "Merged #312 · 42 MB",
        age: "3d",
        branch: "fix/checkout-retry",
        size: "42 MB",
      },
    ];
  }

  function createInitialState() {
    return {
      items: initialItems(),
      selectedId: "agent-question",
      armedAction: null,
      armedTargets: [],
      diffOpen: false,
      marked: [],
      completed: { answer: false, accept: false, land: false },
      lastEvent: null,
    };
  }

  function visibleOrder(state) {
    const ordered = [];
    for (const lane of LANES) {
      for (const item of state.items) {
        if (item.lane === lane.id) ordered.push(item);
      }
    }
    return ordered;
  }

  function completedCount(state) {
    return Number(Boolean(state.completed.answer))
      + Number(Boolean(state.completed.accept))
      + Number(Boolean(state.completed.land));
  }

  function findItem(state, id) {
    return state.items.find((it) => it.id === id) || null;
  }

  function isLandable(item) {
    return Boolean(item && item.lane === "ready" && item.kind === "pr");
  }

  function pickNextSelection(items, movedId) {
    const order = visibleOrder({ items });
    const other = order.filter((it) => it.id !== movedId);
    const next = other.find((it) => it.lane === "needs_me")
      || other.find(isLandable)
      || other.find((it) => it.lane === "maintenance" && it.kind === "worktree")
      || other[0]
      || order[0];
    return next ? next.id : null;
  }

  function moveItemToEnd(items, id, patch) {
    const kept = [];
    let updated = null;
    for (const item of items) {
      if (item.id === id) updated = Object.assign({}, item, patch);
      else kept.push(item);
    }
    if (updated) kept.push(updated);
    return kept;
  }

  function keyToAction(state, event) {
    if (!event || event.metaKey || event.ctrlKey || event.altKey) return null;
    if (event.targetKind === "input") return null;

    const raw = typeof event.key === "string" ? event.key : "";
    const key = raw.length === 1 && raw !== " " ? raw.toLowerCase() : raw;

    // Guard repeat before button exemptions so holding Enter/Space cannot self-confirm.
    if (event.repeat) {
      if (key === "Enter" || key === " ") return { type: "block_repeat" };
      if (key !== "j" && key !== "k" && key !== "ArrowUp" && key !== "ArrowDown") return null;
    }

    if (event.targetKind === "button" && (key === "Enter" || key === " ")) return null;

    const selected = findItem(state, state.selectedId);

    if (key === "j" || key === "ArrowDown") return { type: "move", delta: 1 };
    if (key === "k" || key === "ArrowUp") return { type: "move", delta: -1 };

    const diffVisible = state.diffOpen
      && Boolean(selected && selected.id === "run-result" && selected.lane === "needs_me");

    if (key === "Escape") {
      if (state.armedAction) return { type: "cancel_arm" };
      if (diffVisible) return { type: "toggle_diff", open: false };
      if (state.marked.length > 0) return { type: "clear_marks" };
      return null;
    }

    if (key === "1" || key === "2" || key === "3") {
      if (selected && selected.id === "agent-question" && selected.lane === "needs_me") {
        return { type: "answer", choiceIndex: Number(key) - 1 };
      }
      return null;
    }

    if (key === "a") {
      if (selected && selected.id === "run-result" && selected.lane === "needs_me") {
        return state.armedAction === "accept" ? { type: "noop_handled" } : { type: "arm", action: "accept" };
      }
      return null;
    }

    if (key === "d") {
      if (selected && selected.id === "run-result" && selected.lane === "needs_me") {
        return { type: "toggle_diff" };
      }
      if (selected && selected.lane === "maintenance" && selected.kind === "worktree") {
        return { type: "arm", action: "remove" };
      }
      return null;
    }

    if (key === "l") {
      if (isLandable(selected)) {
        return state.armedAction === "land" ? { type: "confirm_land" } : { type: "arm", action: "land" };
      }
      return null;
    }

    if (key === "x") {
      if (selected && selected.lane === "maintenance" && selected.kind === "worktree") {
        return { type: "toggle_mark", id: selected.id };
      }
      return null;
    }

    if (key === "Enter") {
      if (state.armedAction === "accept") return { type: "confirm_accept" };
      if (state.armedAction === "land") return { type: "confirm_land" };
      if (state.armedAction === "remove") return { type: "confirm_remove" };
      if (selected && selected.id === "agent-question" && selected.lane === "needs_me") {
        return { type: "answer", choiceIndex: 0 };
      }
      if (selected && selected.id === "run-result" && selected.lane === "needs_me") {
        return { type: "arm", action: "accept" };
      }
      if (isLandable(selected)) {
        return { type: "arm", action: "land" };
      }
      return event.targetKind === "row" ? { type: "noop_handled" } : null;
    }

    if (key === " ") {
      return event.targetKind === "row" ? { type: "noop_handled" } : null;
    }

    return null;
  }

  function applyAction(state, action) {
    if (!action || action.type === "block_repeat" || action.type === "noop_handled") return state;

    if (action.type === "reset") {
      const fresh = createInitialState();
      fresh.lastEvent = { kind: "reset" };
      return fresh;
    }

    if (action.type === "move") {
      const order = visibleOrder(state);
      if (order.length === 0) return state;
      const idx = order.findIndex((it) => it.id === state.selectedId);
      const nextIdx = idx < 0
        ? 0
        : Math.max(0, Math.min(order.length - 1, idx + action.delta));
      const nextId = order[nextIdx].id;
      return Object.assign({}, state, {
        selectedId: nextId,
        armedAction: null,
        armedTargets: [],
        lastEvent: { kind: "moved", id: nextId },
      });
    }

    if (action.type === "select") {
      if (!findItem(state, action.id)) return state;
      return Object.assign({}, state, {
        selectedId: action.id,
        armedAction: null,
        armedTargets: [],
        lastEvent: { kind: "selected", id: action.id },
      });
    }

    if (action.type === "answer") {
      const item = findItem(state, "agent-question");
      if (!item || item.lane !== "needs_me") return state;
      const choice = item.choices[action.choiceIndex];
      if (!choice) return state;
      const items = moveItemToEnd(state.items, item.id, {
        lane: "in_flight",
        reason: `Working · chose "${choice.label}"`,
        age: "now",
        chosen: choice.label,
      });
      const completed = Object.assign({}, state.completed, { answer: true });
      return Object.assign({}, state, {
        items,
        selectedId: pickNextSelection(items, item.id),
        armedAction: null,
        armedTargets: [],
        completed,
        lastEvent: { kind: "answered", choice: choice.label },
      });
    }

    if (action.type === "toggle_diff") {
      const run = findItem(state, "run-result");
      const nextOpen = typeof action.open === "boolean" ? action.open : !state.diffOpen;
      if (nextOpen === state.diffOpen) return state;
      return Object.assign({}, state, {
        diffOpen: nextOpen,
        lastEvent: nextOpen && run
          ? {
            kind: "diff_opened",
            file: run.diff.file,
            commentRange: run.diff.commentRange,
            commentText: run.diff.commentText,
          }
          : { kind: "diff_closed" },
      });
    }

    if (action.type === "toggle_mark") {
      const item = findItem(state, action.id);
      if (!item || item.lane !== "maintenance" || item.kind !== "worktree") return state;
      const exists = state.marked.includes(item.id);
      const marked = exists
        ? state.marked.filter((id) => id !== item.id)
        : state.marked.concat([item.id]);
      return Object.assign({}, state, {
        selectedId: item.id,
        marked,
        armedAction: null,
        armedTargets: [],
        lastEvent: { kind: "marked", title: item.title, marked: !exists, count: marked.length },
      });
    }

    if (action.type === "clear_marks") {
      if (state.marked.length === 0) return state;
      return Object.assign({}, state, {
        marked: [],
        armedAction: state.armedAction === "remove" ? null : state.armedAction,
        armedTargets: state.armedAction === "remove" ? [] : state.armedTargets,
        lastEvent: { kind: "marks_cleared" },
      });
    }

    if (action.type === "cancel_arm") {
      if (!state.armedAction) return state;
      return Object.assign({}, state, {
        armedAction: null,
        armedTargets: [],
        lastEvent: { kind: "cancelled_arm" },
      });
    }

    if (action.type === "arm") {
      if (action.action === "accept") {
        const run = findItem(state, "run-result");
        if (!run || run.lane !== "needs_me") return state;
        return Object.assign({}, state, {
          selectedId: run.id,
          armedAction: "accept",
          armedTargets: [run.id],
          lastEvent: { kind: "armed_accept" },
        });
      }
      if (action.action === "land") {
        const pr = findItem(state, state.selectedId);
        if (!isLandable(pr)) return state;
        return Object.assign({}, state, {
          armedAction: "land",
          armedTargets: [pr.id],
          lastEvent: { kind: "armed_land", number: pr.number },
        });
      }
      if (action.action === "remove") {
        const markedWorktrees = state.marked.filter((id) => {
          const item = findItem(state, id);
          return item && item.lane === "maintenance" && item.kind === "worktree";
        });
        const selected = findItem(state, state.selectedId);
        const targets = markedWorktrees.length > 0
          ? markedWorktrees
          : (selected && selected.lane === "maintenance" && selected.kind === "worktree" ? [selected.id] : []);
        if (targets.length === 0) return state;
        const focusId = selected && targets.includes(selected.id) ? selected.id : targets[0];
        return Object.assign({}, state, {
          selectedId: focusId,
          armedAction: "remove",
          armedTargets: targets,
          lastEvent: { kind: "armed_remove", count: targets.length },
        });
      }
      return state;
    }

    if (action.type === "confirm_accept") {
      const run = findItem(state, "run-result");
      if (!run || run.lane !== "needs_me" || state.armedAction !== "accept") return state;
      const items = moveItemToEnd(state.items, run.id, {
        lane: "ready",
        kind: "pr",
        number: 84,
        reason: "Accepted · PR #84 ready to land",
        age: "now",
        branch: "feat/84 → main",
        checks: "CI passed · accepted by you",
        changes: "+64 −11 in 3 files",
      });
      const completed = Object.assign({}, state.completed, { accept: true });
      return Object.assign({}, state, {
        items,
        selectedId: pickNextSelection(items, run.id),
        armedAction: null,
        armedTargets: [],
        diffOpen: false,
        completed,
        lastEvent: { kind: "accepted" },
      });
    }

    if (action.type === "confirm_land") {
      const pr = findItem(state, state.selectedId);
      if (!isLandable(pr) || state.armedAction !== "land") return state;
      const items = moveItemToEnd(state.items, pr.id, {
        lane: "maintenance",
        kind: "landed",
        reason: `Landed #${pr.number} · worktree cleaned up`,
        age: "now",
      });
      const completed = Object.assign({}, state.completed, { land: true });
      return Object.assign({}, state, {
        items,
        selectedId: pickNextSelection(items, pr.id),
        armedAction: null,
        armedTargets: [],
        completed,
        lastEvent: { kind: "landed", number: pr.number },
      });
    }

    if (action.type === "confirm_remove") {
      if (state.armedAction !== "remove") return state;
      const targets = state.armedTargets.filter((id) => {
        const item = findItem(state, id);
        return item && item.lane === "maintenance" && item.kind === "worktree";
      });
      if (targets.length === 0) return state;
      const beforeOrder = visibleOrder(state);
      const prevIdx = beforeOrder.findIndex((it) => it.id === state.selectedId);
      const items = state.items.filter((it) => !targets.includes(it.id));
      const afterOrder = visibleOrder({ items });
      const nextItem = afterOrder.length > 0
        ? afterOrder[Math.min(Math.max(0, prevIdx), afterOrder.length - 1)]
        : null;
      return Object.assign({}, state, {
        items,
        selectedId: nextItem ? nextItem.id : null,
        armedAction: null,
        armedTargets: [],
        marked: state.marked.filter((id) => !targets.includes(id)),
        lastEvent: { kind: "removed", count: targets.length },
      });
    }

    return state;
  }

  function formatAnnouncement(state) {
    const e = state.lastEvent;
    if (!e) return "";
    const done = completedCount(state);
    if (e.kind === "answered") {
      return `Answered api-gateway with "${e.choice}". Moved to In flight. ${done} of 3 tried.`;
    }
    if (e.kind === "diff_opened") {
      return `Diff opened for ${e.file}: ${e.commentRange} ${e.commentText}`;
    }
    if (e.kind === "diff_closed") return "Diff collapsed";
    if (e.kind === "armed_accept") {
      return "Confirm accepting billing run: press Enter or click again, or Esc to cancel";
    }
    if (e.kind === "accepted") {
      return `Accepted billing run. Moved to Ready as PR #84. ${done} of 3 tried.`;
    }
    if (e.kind === "armed_land") {
      return `Confirm landing billing #${e.number}: press l or Enter again, or Esc to cancel`;
    }
    if (e.kind === "landed") {
      return `Landed billing #${e.number}. Moved to Maintenance. ${done} of 3 tried.`;
    }
    if (e.kind === "marked") {
      return `${e.marked ? "Marked" : "Unmarked"} ${e.title}. ${e.count} selected.`;
    }
    if (e.kind === "marks_cleared") return "Cleared worktree selection";
    if (e.kind === "armed_remove") {
      const noun = e.count === 1 ? "worktree" : "worktrees";
      return `Confirm removing ${e.count} ${noun}: press Enter or click again, or Esc to cancel`;
    }
    if (e.kind === "removed") {
      const noun = e.count === 1 ? "worktree" : "worktrees";
      return `Removed ${e.count} ${noun}.`;
    }
    if (e.kind === "cancelled_arm") return "Cancelled confirmation";
    if (e.kind === "reset") return "Demo reset";
    return "";
  }

  function computeNextFocus(action, nextState, prevFocusId) {
    if (action.type === "toggle_diff" || action.type === "toggle_mark") {
      return prevFocusId || (nextState.selectedId ? `row-${nextState.selectedId}` : "reset");
    }
    if (action.type === "arm" && nextState.armedAction) return `confirm-${nextState.armedAction}`;
    if (action.type === "cancel_arm") return nextState.selectedId ? `row-${nextState.selectedId}` : "reset";
    if (action.type === "reset") return prevFocusId === "reset" ? "reset" : `row-${nextState.selectedId}`;
    return nextState.selectedId ? `row-${nextState.selectedId}` : "reset";
  }

  window.RelevoDemo = {
    LANES,
    createInitialState,
    visibleOrder,
    completedCount,
    keyToAction,
    applyAction,
    computeNextFocus,
    formatAnnouncement,
  };

  // DOM helpers.
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "className") node.className = v;
        else if (k === "textContent") node.textContent = v;
        else node.setAttribute(k, String(v));
      }
    }
    if (children) {
      for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function kbd(text) {
    return el("kbd", { textContent: text });
  }

  function renderLaneList(state) {
    const groups = [];
    for (const lane of LANES) {
      const laneItems = state.items.filter((it) => it.lane === lane.id);
      const heading = el("h3", { className: "demo__lane-head" }, [
        el("span", { className: `glyph glyph--${lane.glyph}`, "aria-hidden": "true" }),
        el("span", { textContent: lane.label }),
        el("span", { className: "demo__count", textContent: String(laneItems.length) }),
      ]);

      let body;
      if (laneItems.length === 0) {
        body = el("p", { className: "demo__empty", textContent: "Clear" });
      } else {
        const listItems = laneItems.map((item) => {
          const isSelected = item.id === state.selectedId;
          const isNeedsMe = item.lane === "needs_me";
          const isWorktree = item.lane === "maintenance" && item.kind === "worktree";
          const isMarked = state.marked.includes(item.id);
          const rowClass = [
            "demo__row",
            isSelected ? "is-selected" : "",
            isNeedsMe ? "is-needs-me" : "",
          ].filter(Boolean).join(" ");

          const rowBtn = el("button", {
            type: "button",
            className: rowClass,
            tabindex: isSelected ? "0" : "-1",
            "aria-current": isSelected ? "true" : null,
            "data-role": "row",
            "data-action": "select",
            "data-id": item.id,
            "data-focus-id": `row-${item.id}`,
          }, [
            el("span", { className: "demo__row-top" }, [
              el("span", { className: "demo__row-title", textContent: item.title }),
              el("span", { className: "demo__row-age", textContent: item.age }),
            ]),
            el("span", { className: "demo__row-reason", textContent: item.reason }),
          ]);

          const liChildren = [];
          if (isWorktree) {
            liChildren.push(el("button", {
              type: "button",
              className: `demo__check${isMarked ? " is-checked" : ""}`,
              role: "checkbox",
              "aria-checked": String(isMarked),
              "aria-label": `Mark ${item.title}`,
              "data-action": "toggle-mark",
              "data-id": item.id,
              "data-focus-id": `mark-${item.id}`,
            }, [
              el("span", { className: "demo__box", "aria-hidden": "true", textContent: isMarked ? "✓" : "" }),
            ]));
          }
          liChildren.push(rowBtn);

          return el("li", { className: `demo__item${isWorktree ? " demo__item--markable" : ""}` }, liChildren);
        });
        body = el("ul", { className: "demo__list", role: "list" }, listItems);
      }

      groups.push(el("div", { className: "demo__lane", "data-lane": lane.id }, [heading, body]));
    }

    const children = [el("div", { className: "demo__lanes" }, groups)];

    if (state.marked.length > 0) {
      const bulkChildren = [
        el("span", {
          className: "demo__bulk-count",
          textContent: `${state.marked.length} selected`,
        }),
        el("div", { className: "demo__bulk-actions" }, [
          el("button", {
            type: "button",
            className: "btn btn--small",
            "data-action": "clear-marks",
            "data-focus-id": "bulk-clear",
          }, [kbd("Esc"), " Clear"]),
          state.armedAction === "remove"
            ? el("span", { className: "demo__bulk-note", textContent: "Confirm in panel" })
            : el("button", {
              type: "button",
              className: "btn btn--small btn--solid",
              "data-action": "arm-remove",
              "data-focus-id": "bulk-remove",
            }, [kbd("d"), " Remove"]),
        ]),
      ];
      children.push(el("div", { className: "demo__bulk" }, bulkChildren));
    }

    return el("div", { className: "demo__pane demo__pane--list" }, children);
  }

  function renderInspector(state) {
    const item = findItem(state, state.selectedId);
    if (!item) {
      return el("div", { className: "demo__pane demo__pane--detail" }, [
        el("p", { className: "demo__empty", textContent: "All worktrees cleaned up. Reset to try again." }),
      ]);
    }

    const laneMeta = LANES.find((l) => l.id === item.lane) || LANES[0];
    const header = el("div", { className: "demo__detail-head" }, [
      el("div", { className: "demo__meta" }, [
        el("span", { className: "demo__pill" }, [
          el("span", { className: `glyph glyph--${laneMeta.glyph}`, "aria-hidden": "true" }),
          laneMeta.label,
        ]),
        el("span", { className: "demo__repo", textContent: item.repo }),
        el("span", { className: "demo__age", textContent: item.age }),
      ]),
      el("h3", { className: "demo__detail-title", textContent: item.title }),
      el("p", { className: "demo__detail-reason", textContent: item.reason }),
    ]);

    const body = [header];

    if (item.id === "agent-question" && item.lane === "needs_me") {
      const choiceButtons = item.choices.map((choice, idx) => el("button", {
        type: "button",
        className: `demo__choice${idx === 0 ? " demo__choice--primary" : ""}`,
        "data-action": "answer",
        "data-choice": String(idx),
        "data-focus-id": `choice-${idx}`,
      }, [
        kbd(choice.key),
        el("span", { className: "demo__choice-copy" }, [
          el("strong", { textContent: choice.label }),
          el("span", { textContent: choice.detail }),
        ]),
      ]));
      body.push(el("div", { className: "demo__choices" }, choiceButtons));
    } else if (item.id === "agent-question" && item.lane === "in_flight") {
      body.push(el("p", {
        className: "demo__status-card",
        textContent: `Answer sent (${item.chosen}). The agent resumed in its own worktree.`,
      }));
    } else if (item.kind === "run") {
      const steps = el("ol", { className: "demo__steps" }, item.relaySteps.map((step) => el("li", {
        className: step.role === "You" ? "is-you" : "",
      }, [
        el("strong", { textContent: step.role }),
        el("span", { textContent: step.detail }),
      ])));
      body.push(steps);

      const diffBtn = el("button", {
        type: "button",
        className: "btn btn--small",
        "aria-expanded": String(state.diffOpen),
        "data-action": "toggle-diff",
        "data-focus-id": "toggle-diff",
      }, [kbd("d"), state.diffOpen ? " Hide diff" : " Inspect diff"]);

      const acceptBtn = state.armedAction === "accept"
        ? el("button", {
          type: "button",
          className: "btn btn--small demo__confirm",
          "data-action": "confirm-accept",
          "data-focus-id": "confirm-accept",
        }, [kbd("Enter"), " Confirm accept"])
        : el("button", {
          type: "button",
          className: "btn btn--small btn--solid",
          "data-action": "arm-accept",
          "data-focus-id": "arm-accept",
        }, [kbd("a"), " Accept"]);

      const actionBar = [diffBtn, acceptBtn];
      if (state.armedAction === "accept") {
        actionBar.push(el("button", {
          type: "button",
          className: "btn btn--small",
          "data-action": "cancel-arm",
          "data-focus-id": "cancel-arm",
        }, [kbd("Esc"), " Cancel"]));
      }
      body.push(el("div", { className: "demo__actions" }, actionBar));

      if (state.diffOpen) {
        const codeLines = item.diff.lines.map((line) => el("div", {
          className: `demo__diff-line${line.commented ? " is-commented" : ""}`,
        }, [
          el("span", { className: "demo__diff-num", textContent: String(line.num) }),
          el("code", { textContent: line.text }),
        ]));
        body.push(el("div", { className: "demo__diff" }, [
          el("div", { className: "demo__diff-head" }, [
            el("code", { textContent: item.diff.file }),
            el("span", { textContent: item.diff.hunk }),
          ]),
          el("div", { className: "demo__diff-code" }, codeLines),
          el("div", { className: "demo__comment" }, [
            el("strong", { textContent: `Reviewer note · ${item.diff.commentRange}` }),
            el("p", { textContent: item.diff.commentText }),
          ]),
        ]));
      }
    } else if (item.id === "working-agent") {
      body.push(el("p", { className: "demo__status-card", textContent: item.detail }));
    } else if (isLandable(item)) {
      body.push(el("dl", { className: "demo__facts" }, [
        el("div", null, [el("dt", { textContent: "Branch" }), el("dd", { textContent: item.branch })]),
        el("div", null, [el("dt", { textContent: "Checks" }), el("dd", { textContent: item.checks })]),
        el("div", null, [el("dt", { textContent: "Changes" }), el("dd", { textContent: item.changes })]),
      ]));
      const landActions = [];
      if (state.armedAction === "land") {
        landActions.push(el("button", {
          type: "button",
          className: "btn btn--small demo__confirm",
          "data-action": "confirm-land",
          "data-focus-id": "confirm-land",
        }, [kbd("l"), " Confirm land"]));
        landActions.push(el("button", {
          type: "button",
          className: "btn btn--small",
          "data-action": "cancel-arm",
          "data-focus-id": "cancel-arm",
        }, [kbd("Esc"), " Cancel"]));
      } else {
        landActions.push(el("button", {
          type: "button",
          className: "btn btn--small btn--solid",
          "data-action": "arm-land",
          "data-focus-id": "arm-land",
        }, [kbd("l"), " Land"]));
      }
      body.push(el("div", { className: "demo__actions" }, landActions));
    } else if (item.kind === "landed") {
      body.push(el("p", {
        className: "demo__status-card",
        textContent: "Merged on GitHub and cleaned up its worktree. Kept here as a landed record.",
      }));
    } else if (item.kind === "worktree") {
      const isMarked = state.marked.includes(item.id);
      const count = state.armedAction === "remove" ? state.armedTargets.length : Math.max(1, state.marked.length);
      body.push(el("dl", { className: "demo__facts" }, [
        el("div", null, [el("dt", { textContent: "Branch" }), el("dd", { textContent: item.branch })]),
        el("div", null, [el("dt", { textContent: "Disk" }), el("dd", { textContent: item.size })]),
      ]));
      const wtActions = [];
      if (state.armedAction === "remove") {
        wtActions.push(el("button", {
          type: "button",
          className: "btn btn--small demo__confirm",
          "data-action": "confirm-remove",
          "data-focus-id": "confirm-remove",
        }, [kbd("Enter"), ` Confirm remove (${count})`]));
        wtActions.push(el("button", {
          type: "button",
          className: "btn btn--small",
          "data-action": "cancel-arm",
          "data-focus-id": "cancel-arm",
        }, [kbd("Esc"), " Cancel"]));
      } else {
        wtActions.push(el("button", {
          type: "button",
          className: "btn btn--small",
          "data-action": "toggle-mark",
          "data-id": item.id,
          "data-focus-id": `detail-mark-${item.id}`,
        }, [kbd("x"), isMarked ? " Unmark" : " Mark"]));
        wtActions.push(el("button", {
          type: "button",
          className: "btn btn--small btn--solid",
          "data-action": "arm-remove",
          "data-focus-id": "arm-remove",
        }, [kbd("d"), " Remove"]));
      }
      body.push(el("div", { className: "demo__actions" }, wtActions));
    }

    return el("div", { className: "demo__pane demo__pane--detail" }, body);
  }

  function renderStage(stageEl, state) {
    const done = completedCount(state);
    const bar = el("div", { className: "demo__bar" }, [
      el("span", {
        className: `demo__progress${done === 3 ? " is-done" : ""}`,
        textContent: `${done} of 3 tried`,
      }),
      el("button", {
        type: "button",
        className: "btn btn--small",
        "data-action": "reset",
        "data-focus-id": "reset",
        textContent: "Reset",
      }),
    ]);

    const grid = el("div", { className: "demo__grid" }, [
      renderLaneList(state),
      renderInspector(state),
    ]);

    const legend = el("div", { className: "demo__legend", role: "group", "aria-label": "Keyboard shortcuts" }, [
      el("span", null, [kbd("j"), kbd("k"), " move"]),
      el("span", null, [kbd("1"), "–", kbd("3"), " answer"]),
      el("span", null, [kbd("a"), " accept"]),
      el("span", null, [kbd("d"), " diff / remove"]),
      el("span", null, [kbd("l"), " land"]),
      el("span", null, [kbd("x"), " mark"]),
      el("span", null, [kbd("Esc"), " cancel"]),
    ]);

    stageEl.replaceChildren(bar, grid, legend);
  }

  function mountDemo() {
    const appEl = document.getElementById("demo-app");
    const stageEl = document.getElementById("demo-stage");
    const liveEl = document.getElementById("demo-live");
    if (!appEl || !stageEl) return;

    let state = createInitialState();
    let announceToken = 0;
    let announceTimer = null;
    let lastSaid = "";

    function announce(text) {
      if (!liveEl || !text) return;
      announceToken += 1;
      const token = announceToken;
      clearTimeout(announceTimer);
      let words = text;
      if (words === lastSaid) words += "\u00A0";
      lastSaid = words;
      liveEl.textContent = "";
      announceTimer = setTimeout(() => {
        if (token !== announceToken) return;
        liveEl.textContent = words;
      }, 20);
    }

    function focusTarget(focusId) {
      const target = (focusId && stageEl.querySelector(`[data-focus-id="${focusId}"]`))
        || (state.selectedId && stageEl.querySelector(`[data-focus-id="row-${state.selectedId}"]`))
        || stageEl.querySelector('[data-focus-id="reset"]');
      if (target) target.focus({ preventScroll: true });
      return target;
    }

    // A key brings what it focused into view. A tap brings the detail when it sits below the lanes, or the
    // confirm button it armed; anything else the visitor tapped is already on screen.
    function reveal(action, target, pointer) {
      if (!target) return;
      if (!pointer || action.type === "arm") {
        target.scrollIntoView({ block: "nearest" });
      } else if (action.type === "select") {
        const detail = stageEl.querySelector(".demo__pane--detail");
        const stacked = detail.getBoundingClientRect().top >= target.getBoundingClientRect().bottom;
        if (stacked) detail.scrollIntoView({ block: "nearest" });
      }
    }

    function dispatch(action, pointer, triggerFocusId) {
      const prevActive = document.activeElement;
      const activeFocusId = prevActive && typeof prevActive.getAttribute === "function"
        ? prevActive.getAttribute("data-focus-id")
        : null;
      const prevFocusId = triggerFocusId || activeFocusId || null;
      const nextState = applyAction(state, action);
      if (nextState === state) return;
      state = nextState;
      renderStage(stageEl, state);
      const msg = formatAnnouncement(state);
      if (msg) announce(msg);
      reveal(action, focusTarget(computeNextFocus(action, state, prevFocusId)), pointer);
    }

    function targetKindOf(target) {
      if (!target || !target.tagName) return "container";
      const tag = target.tagName.toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return "input";
      const btn = typeof target.closest === "function" ? target.closest("button") : null;
      if (!btn || !appEl.contains(btn)) return "container";
      return btn.getAttribute("data-role") === "row" ? "row" : "button";
    }

    appEl.addEventListener("keydown", (event) => {
      // A screen reader can focus a row without clicking it. Keys then act on that row, and Enter or Space
      // fall through to its click, which selects it.
      const row = event.target.closest('button[data-role="row"]');
      const strayed = Boolean(row) && row.getAttribute("data-id") !== state.selectedId;
      const from = strayed && event.key !== "Escape"
        ? applyAction(state, { type: "select", id: row.getAttribute("data-id") })
        : state;
      const action = keyToAction(from, {
        key: event.key,
        repeat: Boolean(event.repeat),
        metaKey: Boolean(event.metaKey),
        ctrlKey: Boolean(event.ctrlKey),
        altKey: Boolean(event.altKey),
        targetKind: strayed ? "button" : targetKindOf(event.target),
      });
      if (!action) return;
      event.preventDefault();
      if (action.type === "block_repeat" || action.type === "noop_handled") return;
      state = from;
      dispatch(action, false);
    });

    appEl.addEventListener("click", (event) => {
      const btn = event.target && typeof event.target.closest === "function"
        ? event.target.closest("button[data-action]")
        : null;
      if (!btn || !appEl.contains(btn)) {
        appEl.focus({ preventScroll: true });
        return;
      }
      const kind = btn.getAttribute("data-action");
      const id = btn.getAttribute("data-id");
      const triggerId = btn.getAttribute("data-focus-id");
      // Enter and Space click with no pointer: detail is 0.
      const pointer = event.detail > 0;
      if (kind === "select") dispatch({ type: "select", id }, pointer, triggerId);
      else if (kind === "answer") dispatch({ type: "answer", choiceIndex: Number(btn.getAttribute("data-choice")) }, pointer, triggerId);
      else if (kind === "toggle-diff") dispatch({ type: "toggle_diff" }, pointer, triggerId);
      else if (kind === "arm-accept") dispatch({ type: "arm", action: "accept" }, pointer, triggerId);
      else if (kind === "confirm-accept") dispatch({ type: "confirm_accept" }, pointer, triggerId);
      else if (kind === "arm-land") dispatch({ type: "arm", action: "land" }, pointer, triggerId);
      else if (kind === "confirm-land") dispatch({ type: "confirm_land" }, pointer, triggerId);
      else if (kind === "toggle-mark") dispatch({ type: "toggle_mark", id }, pointer, triggerId);
      else if (kind === "clear-marks") dispatch({ type: "clear_marks" }, pointer, triggerId);
      else if (kind === "arm-remove") dispatch({ type: "arm", action: "remove" }, pointer, triggerId);
      else if (kind === "confirm-remove") dispatch({ type: "confirm_remove" }, pointer, triggerId);
      else if (kind === "cancel-arm") dispatch({ type: "cancel_arm" }, pointer, triggerId);
      else if (kind === "reset") dispatch({ type: "reset" }, pointer, triggerId);
    });

    function focusSelectedRow() {
      focusTarget(state.selectedId ? `row-${state.selectedId}` : "reset");
    }

    for (const link of document.querySelectorAll('a[href="#demo"]')) {
      link.addEventListener("click", () => {
        setTimeout(focusSelectedRow, 0);
      });
    }
    window.addEventListener("hashchange", () => {
      if (window.location && window.location.hash === "#demo") focusSelectedRow();
    });

    renderStage(stageEl, state);
  }

  mountDemo();
})();

// Pure Node unit tests for relevo-spaces (no Herdr fake).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

import { parsePorcelainV2 } from "../lib/porcelain.js";
import { compileRule, folderFor, matches } from "../lib/folder-rules.js";
import {
  DAY_MS,
  branchNote,
  buildModel,
  duplicateSpaceIds,
  endedShells,
  mostUrgent,
  movesTo,
  portsIn,
  quietSpaces,
} from "../model.js";

describe("relevo-spaces pure module isolation", () => {
  it("lib/porcelain.js, lib/folder-rules.js and model.js do not import herdr, gpui or stateful wrappers", () => {
    for (const rel of ["../lib/porcelain.js", "../lib/folder-rules.js", "../model.js"]) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      assert.doesNotMatch(src, /from\s+["'](?:herdr|gpui-[^"']+)["']/, rel);
      assert.doesNotMatch(src, /from\s+["']\.\/(?:folders|git)\.js["']/, rel);
    }
  });
});

describe("parsePorcelainV2", () => {
  it("parses branch, ahead/behind, modified, renamed, unmerged and untracked entries", () => {
    const out = [
      "# branch.oid 0123456789abcdef",
      "# branch.head feat/pure-tests",
      "# branch.upstream origin/feat/pure-tests",
      "# branch.ab +3 -2",
      "1 .M N... 100644 100644 100644 aaa bbb src/a.js",
      "2 R. N... 100644 100644 100644 ccc ddd R100 src/new.js\tsrc/old.js",
      "u UU N... 100644 100644 100644 100644 aaa bbb ccc src/conflict.js",
      "? untracked.txt",
    ].join("\n");
    assert.deepEqual(parsePorcelainV2(out), {
      branch: "feat/pure-tests",
      ahead: 3,
      behind: 2,
      changed: 4,
    });
  });

  it("returns null branch on detached HEAD and zero ahead/behind without upstream", () => {
    const detached = "# branch.oid deadbeef\n# branch.head (detached)\n1 M. N... 100644 100644 100644 a b file.js\n";
    assert.deepEqual(parsePorcelainV2(detached), { branch: null, ahead: 0, behind: 0, changed: 1 });

    const localOnly = "# branch.oid deadbeef\n# branch.head topic\n";
    assert.deepEqual(parsePorcelainV2(localOnly), { branch: "topic", ahead: 0, behind: 0, changed: 0 });
  });

  it("handles empty, null and undefined input cleanly", () => {
    const empty = { branch: null, ahead: 0, behind: 0, changed: 0 };
    assert.deepEqual(parsePorcelainV2(""), empty);
    assert.deepEqual(parsePorcelainV2(null), empty);
    assert.deepEqual(parsePorcelainV2(undefined), empty);
  });
});

describe("folder rules (compileRule / matches / folderFor)", () => {
  it("expands ~ only at a path boundary and ignores trailing slashes or blank patterns", () => {
    assert.equal(compileRule(""), null);
    assert.equal(compileRule("   "), null);
    assert.equal(compileRule(null), null);

    const homeGlob = compileRule("~/code/*/");
    assert.ok(homeGlob.test("/Users/dev/code/app"));
    assert.ok(homeGlob.test("/home/dev/code/app/sub"));
    assert.ok(homeGlob.test("/root/code/app"));
    assert.equal(homeGlob.test("/Users/dev/other/app"), false);

    // ~foo must NOT expand to $HOME
    const tildeName = compileRule("~foo");
    assert.equal(tildeName.test("/Users/devfoo"), false);
    assert.equal(tildeName.test("/rootfoo"), false);
  });

  it("matches comma-separated rules and falls back to rules if manual override targets a deleted folder", () => {
    const work = { id: "work", name: "Work", match: "api, ~/clients/*" };
    const personal = { id: "pers", name: "Personal", match: "~/personal/*" };
    const data = { list: [work, personal], of: { s1: "pers", s2: "deleted-folder" } };

    assert.equal(matches(work, "/srv/org/api/service"), true);
    assert.equal(matches(work, ""), false);

    assert.equal(folderFor("s1", "/Users/dev/clients/acme", data)?.id, "pers");
    assert.equal(folderFor("s2", "/Users/dev/clients/acme", data)?.id, "work");
    assert.equal(folderFor("s3", "/tmp/unmatched", data), null);
  });
});

describe("spaces model helpers", () => {
  it("groups linked worktrees under main, keeps orphan worktrees standalone, separates remote machines and sinks quiet units", () => {
    const spaces = [
      { id: "main-sp", name: "repo", folder: "/srv/repo", tabs: [{ id: "t1" }] },
      { id: "wt-sp", name: "repo-wt", folder: "/srv/repo-wt", tabs: [{ id: "t2" }] },
      { id: "orphan-sp", name: "orphan", folder: "/srv/orphan-wt", tabs: [{ id: "t3" }] },
      { id: "quiet-sp", name: "old", folder: "/srv/old", tabs: [{ id: "t4" }] },
      { id: "vps/r1", name: "remote-api", machine: "vps", folder: "/srv/remote", tabs: [{ id: "t5" }] },
    ];
    const panes = [];
    const git = {
      [JSON.stringify([null, "/srv/repo"])]: { repo: "r:main", linked: false, branch: "main" },
      [JSON.stringify([null, "/srv/repo-wt"])]: { repo: "r:main", linked: true, branch: "feat/x" },
      [JSON.stringify([null, "/srv/orphan-wt"])]: { repo: "r:missing", linked: true, branch: "fix/y" },
    };
    const folders = { list: [{ id: "f1", name: "Work", match: "repo, orphan-wt, old" }], of: {} };

    const { groups, order } = buildModel({ spaces, panes, git, folders, quiet: new Set(["quiet-sp"]) });
    assert.deepEqual(groups.map((g) => g.id), ["f1", "machine:vps"]);

    const workRows = groups[0].rows;
    assert.deepEqual(
      workRows.map((r) => [r.w.id, r.tree, r.kids, r.quiet]),
      [
        ["main-sp", null, 1, false],
        ["wt-sp", "last", 0, false],
        ["orphan-sp", null, 0, false],
        ["quiet-sp", null, 0, true],
      ],
    );
    assert.deepEqual(order, ["main-sp", "wt-sp", "orphan-sp", "quiet-sp", "vps/r1"]);
  });

  it("computes minimal 1-based movesTo transitions", () => {
    assert.deepEqual(movesTo(["a", "b", "c"], ["a", "b", "c"]), []);
    assert.deepEqual(movesTo(["a", "b", "c"], ["c", "a", "b"]), [{ id: "c", index: 1 }]);
    assert.deepEqual(movesTo(["a", "b", "c"], ["c", "b", "a"]), [
      { id: "c", index: 1 },
      { id: "b", index: 2 },
    ]);
  });

  it("formats branchNote for main/master, matching name, detached and refused repos", () => {
    assert.equal(branchNote({ branch: "main" }, "app"), null);
    assert.equal(branchNote({ branch: "master" }, "app"), null);
    assert.equal(branchNote({ branch: "App" }, "app"), null);
    assert.equal(branchNote({ branch: "feat/ui" }, "app"), "feat/ui");
    assert.equal(branchNote({ branch: null }, "app"), "detached");
    assert.equal(branchNote({ branch: null, refused: "untrusted" }, "app"), null);
    assert.equal(branchNote(null, "app"), null);
  });

  it("ranks mostUrgent, sorts unique portsIn and detects quietSpaces past DAY_MS", () => {
    assert.equal(mostUrgent(["idle", "working", "done"]), "done");
    assert.equal(mostUrgent(["working", "blocked", "done"]), "blocked");
    assert.equal(mostUrgent([]), null);

    const life = {
      terminals: [{ ports: [8080, 3000] }],
      servers: [{ ports: [3000, 5173] }],
    };
    assert.deepEqual(portsIn(life), [3000, 5173, 8080]);

    const now = 10 * DAY_MS;
    const rows = [
      { w: { id: "idle-old", name: "old", active: false, status: "idle" }, g: { changed: 0 } },
      { w: { id: "dirty-old", name: "dirty", active: false, status: "idle" }, g: { changed: 2 } },
      { w: { id: "fresh", name: "fresh", active: false, status: "idle" }, g: { changed: 0 } },
    ];
    const by = new Map();
    const touched = { "idle-old": now - DAY_MS - 1, "dirty-old": now - 2 * DAY_MS };
    const { quiet, changed } = quietSpaces(rows, by, { touched, now });
    assert.equal(quiet.has("idle-old"), true);
    assert.equal(quiet.has("dirty-old"), false);
    assert.equal(quiet.has("fresh"), false);
    assert.deepEqual(changed.sort(), ["dirty-old", "fresh"]);
  });

  it("identifies duplicate local folder spaces and ignores remote machines", () => {
    const rows = [
      { w: { id: "s1", name: "relevo", folder: "/srv/relevo" }, g: { top: "/srv/relevo" }, path: "/srv/relevo" },
      { w: { id: "s2", name: "relevo", folder: "/srv/relevo/" }, g: null, path: "/srv/relevo/" },
      { w: { id: "s4", name: "docs", folder: "/srv/relevo/docs" }, g: { top: "/srv/relevo" }, path: "/srv/relevo/docs" },
      { w: { id: "vps/s3", name: "relevo", machine: "vps" }, g: null, path: "/srv/relevo" },
    ];
    const dups = duplicateSpaceIds(rows);
    assert.equal(dups.size, 1);
    assert.equal(dups.get("s2"), "s1");
  });

  it("offers an ended agent's shell for closing only while it still rests and is not focused", () => {
    const row = (address) => ({ address, live: true, exitedAgent: true });
    const term = (address, over = {}) => ({ address, state: "live", pid: 10, foreground: { pid: 10 }, labels: { "agent.ended": "1700000000" }, ...over });
    const alive = { terminals: ["rests", "focused", "vim", "resumed", "closed"].map(row) };
    const terms = [term("rests"), term("focused"), term("vim", { foreground: { pid: 99 } }), term("resumed", { labels: {} }), term("closed", { state: "finished" })];
    assert.deepEqual(endedShells(alive, terms, "focused"), ["rests"]);
    assert.deepEqual(endedShells(null, terms), []);
  });
});

// The hook's notes of permission requests, and how the screen reader uses them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { noteAsk, parseNotes } from "../lib/asks.js";
import { readPrompt, reasonOf } from "../lib/prompt.js";

const FENCED = "╌".repeat(20), RULE = "─".repeat(20);
const CHOICES = [" Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No", ""];
const bash = (command, at = 1000) => ({ at, terminal: "t1", cwd: "/repo", tool: "Bash", input: { command, description: "Deploy it" } });
// The dialog's top has scrolled away: only the command's end is on screen.
const cutScreen = (...tail) => [...tail.map((l) => ` ${l}`), FENCED, ...CHOICES].join("\n");
const LONG = ["set -e", ...Array.from({ length: 70 }, (_, i) => `echo step ${i}`), "git push --force origin main"];
const TAIL = LONG.slice(-5), WHOLE = LONG.join("\n");
const used = (notes, visible = TAIL, since = 1000) => Boolean(noteAsk(notes, visible, { since }));

test("parseNotes: lines with a tool, its input and a time, written for this terminal", () => {
  assert.deepEqual(parseNotes(null, "t1"), []);
  const raw = `${JSON.stringify(bash("one"))}\n\n${JSON.stringify(bash("two"))}\n`;
  assert.deepEqual(parseNotes(raw, "t1").map((n) => n.input.command), ["one", "two"]);
  // One line that isn't a whole note of this terminal makes all of them unusable.
  for (const bad of ["{not json", '{"tool":"Bash"}', JSON.stringify({ ...bash("x"), at: "soon" }), JSON.stringify({ ...bash("x"), terminal: "t2" })]) {
    assert.equal(parseNotes(`${raw}${bad}`, "t1"), null, bad);
  }
});

test("a command cut by the screen shows whole from its note, and can be answered", () => {
  const screen = cutScreen(...TAIL);
  const blind = readPrompt(screen);
  assert.equal(blind.unparsed, true);
  assert.deepEqual(blind.options, []);
  const p = readPrompt(screen, [bash("npm test", 400), bash(WHOLE, 999)], 1000);
  assert.deepEqual(p.ask, { title: "Bash command", about: "Deploy it", body: LONG, cut: false });
  assert.deepEqual(p.options.map((o) => o.label), ["Yes", "Yes, and don't ask again", "No"]);
  assert.equal(reasonOf(p), "Run: set -e · +71 lines");
});

test("a line the terminal wrapped still matches, at a space or inside a word", () => {
  const wide = "curl -sS https://example.com/install.sh --retry 3 --output /tmp/install.sh";
  const notes = [bash(`${WHOLE}\n${wide}`)];
  assert.equal(used(notes, ["echo step 69", "git push --force origin main", "curl -sS https://example.com/install.sh", "--retry 3 --output /tmp/install.sh"]), true);
  assert.equal(used(notes, ["git push --force origin main", "curl -sS https://exam", "ple.com/install.sh --retry 3 --output /tmp/install.sh"]), true);
});

test("every line still on screen must be the note's own end, spaces included", () => {
  assert.equal(used([bash(WHOLE)]), true);
  // Another command with the same last line, or the same first lines.
  assert.equal(used([bash(`rm -rf /data\n${LONG.at(-1)}`)]), false);
  assert.equal(used([bash(WHOLE)], [...TAIL.slice(0, 4), "rm -rf /data"]), false);
  assert.equal(used([bash(WHOLE)], ["rm -rf /data", ...TAIL.slice(1)]), false);
  // The noted command went on after what the screen shows.
  assert.equal(used([bash(`${WHOLE}\nrm -rf /data`)]), false);
  // A space the note doesn't have, or lacks.
  assert.equal(used([bash(`${WHOLE}\nrm -rf /tmp/build-cache/old`)], [...TAIL, "rm -rf / tmp/build-cache/old"]), false);
  assert.equal(used([bash(`${WHOLE}\nrm -rf / tmp/build-cache/old`)], [...TAIL, "rm -rf /tmp/build-cache/old"]), false);
  assert.equal(used([bash(WHOLE)], ["origin main"]), false);
});

test("two requests noted as the wait began, an older one or no known time fill nothing", () => {
  assert.equal(used([bash(WHOLE, 995), bash(WHOLE, 996)]), false);
  assert.equal(used([bash(WHOLE, 980), bash(WHOLE, 996)]), true);
  assert.equal(used([bash(WHOLE, 980)]), false);
  // A request the hook could only note by its time counts as one.
  assert.equal(used([{ at: 997, terminal: "t1", tool: "", input: {} }, bash(WHOLE, 998)]), false);
  assert.equal(used([bash(WHOLE, 1005)]), true);
  assert.equal(used([bash(WHOLE)], TAIL, null), false);
  assert.equal(used([]), false);
  assert.equal(used(null), false);
  const stale = readPrompt(cutScreen(...TAIL), [bash("npm test")], 1000);
  assert.equal(stale.unparsed, true);
  assert.deepEqual(stale.options, []);
});

test("a dialog the screen reads whole, or one with nothing of the request on screen, keeps to the screen", () => {
  const screen = [RULE, " Bash command", " Run the tests", FENCED, " npm test", FENCED, ...CHOICES].join("\n");
  const p = readPrompt(screen, [bash("npm test\necho hidden")], 1000);
  assert.deepEqual(p.ask, { title: "Bash command", about: "Run the tests", body: ["npm test"], cut: false });
  const blind = readPrompt(CHOICES.join("\n"), [bash(WHOLE)], 1000);
  assert.equal(blind.unparsed, true);
  assert.equal(blind.ask, null);
});

test("a plan cut by the screen shows whole; other tools and other dialogs get nothing from a note", () => {
  const text = "# Plan\n\n1. **Read** the config loader\n2. Write the migration\n3. Test it on a copy";
  const plan = { at: 1000, terminal: "t1", tool: "ExitPlanMode", input: { plan: text } };
  const screen = [" 1. Read the config loader", " 2. Write the migration", " 3. Test it on a copy", FENCED,
    " Claude has written up a plan and is ready to execute. Would you like to proceed?", " ❯ 1. Yes", "   2. No", ""].join("\n");
  const p = readPrompt(screen, [plan], 1000);
  assert.deepEqual(p.ask.body, ["# Plan", "1. **Read** the config loader", "2. Write the migration", "3. Test it on a copy"]);
  assert.equal(p.ask.cut, false);
  assert.equal(reasonOf(p), "Plan to approve");
  assert.equal(noteAsk([plan], TAIL, { since: 1000 }), null);
  assert.equal(noteAsk([bash(WHOLE)], TAIL, { since: 1000, plan: true }), null);
  for (const tool of ["Edit", "Write", "WebFetch", "AskUserQuestion", "mcp__github__create_issue"]) {
    assert.equal(noteAsk([{ at: 1000, terminal: "t1", tool, input: { command: WHOLE, file_path: "/a" } }], TAIL, { since: 1000 }), null, tool);
  }
});

test("Antigravity: its trust question is not a login, and its command request reads as one to run", () => {
  const trust = "Accessing workspace:\n\n/w/app\n\nDo you trust the contents of this project?\n\n> Yes, I trust this folder\n  No, exit\n\n  ↑/↓ Navigate · enter Confirm";
  const t = readPrompt(trust);
  assert.equal(t.trust, true);
  assert.equal(t.options.length, 0);
  assert.equal(reasonOf(t, { kind: "auth", msg: "" }), "Trust this folder?");
  const ask = "Command\n────────\n\nRequesting permission for:\n   rm a.txt\n\nRun this command?\n> 1. Yes, run command\n  2. Yes, and always allow in this conversation for commands that start with 'rm a.txt'\n  3. Yes, and always allow for commands that start with 'rm a.txt' (Persist to settings.json)\n  4. No, cancel\n\n  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command\nesc to cancel      accept-edits · Gemini 3.8 Flash · medium";
  const p = readPrompt(ask);
  assert.equal(p.options.length, 4);
  assert.equal(p.cursor, 1);
  assert.equal(reasonOf(p, { kind: "permission", msg: "Approve Bash: rm a.txt" }), "Run: rm a.txt");
});

test("Codex: its trust question is never answered from a card, wrapped or with the cursor moved", () => {
  const dialog = (...choices) => ["  Folder access", "  /w/app", "", "  Trust this folder? Codex can read, edit, and run files here, subject to your",
    "  permission settings. Your trust decision will be saved.", "", ...choices, "", "  enter continue · esc back · ⌃c quit"].join("\n");
  for (const screen of [
    dialog("› 1. Trust and continue", "  2. Back to Agent Command Center"),
    dialog("  1. Trust and continue", "› 2. Back to Agent Command Center"),
    dialog("› 1. Trust and", "     continue", "  2. Back to Agent", "     Command Center"),
  ]) {
    const prompt = readPrompt(screen);
    assert.deepEqual([prompt.trust, prompt.unparsed, prompt.options], [true, true, []], screen);
    assert.equal(reasonOf(prompt), "Trust this folder?");
  }
  assert.equal(readPrompt("Which one?\n› 1. Continue\n  2. Trust and continue").options.length, 2);
  const other = readPrompt("The server's certificate is self-signed. Connect?\n› 1. Trust and continue\n  2. Cancel");
  assert.deepEqual([other.trust, other.options.length], [undefined, 2]);
});

test("Codex: a pane too short or narrow for its trust question still offers no choice", () => {
  // As Codex wraps: at blanks, and inside a word longer than the line.
  const wrap = (text, width) => text.split(" ").flatMap((word) => word.match(new RegExp(`.{1,${width}}`, "g"))).reduce((lines, word) => {
    const last = lines.at(-1);
    if (last && `${last} ${word}`.length <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
    return lines;
  }, []).map((line) => `  ${line}`);
  for (const width of [100, 60, 30, 18, 10, 7, 5]) {
    for (const cursor of [1, 2]) {
      const choice = (n, text) => wrap(text, width).map((line, i) => (i ? `   ${line}` : `${n === cursor ? "›" : " "} ${n}.${line.slice(1)}`));
      const lines = [...wrap("Folder access", width), "  /w/app", "",
        ...wrap("Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code automatically, even without a model request. Continue only if you trust these files. Your trust decision will be saved.", width), "",
        ...choice(1, "Trust and continue"), ...choice(2, "Back to Agent Command Center"), "", "  enter continue · esc back · ⌃c quit"];
      const first = lines.findIndex((line) => /1\. /.test(line)), second = lines.findIndex((line) => /2\. /.test(line));
      // A short pane cuts the bottom: every height that shows choice 1, with choice 1 itself cut or whole.
      for (let end = first + 1; end <= lines.length; end++) {
        const prompt = readPrompt(lines.slice(0, end).join("\n"));
        // With the cursor below the screen there is no cursor to read, so nothing to offer either.
        assert.deepEqual([prompt.options, cursor === 1 || end > second ? prompt.trust : true], [[], true], `width ${width}, ${end} lines`);
      }
      // And a screen that starts further down, down to the choices alone.
      for (let top = 1; top <= first; top++) assert.deepEqual(readPrompt(lines.slice(top).join("\n")).options, [], `width ${width}, from line ${top}`);
    }
  }
  for (const screen of ["Which one?\n› 1. Trust\n  2. Cancel", "Which certificate?\n› 1. Trust and\n     remember it\n  2. Cancel"]) {
    assert.equal(readPrompt(screen).options.length, 2, screen);
  }
});

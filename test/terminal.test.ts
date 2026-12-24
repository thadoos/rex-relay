import { test } from "node:test";
import assert from "node:assert/strict";
import { expandsHistory, makeTerminal, outputSince } from "../src/terminal.ts";
import type { Process, Program, Rex } from "../src/rex.ts";

const target = { session: "session:s", blockId: "block:1" };
const RAW = { echo: false, canonical: false };
const LINE = { echo: true, canonical: true };

const terminal = (state: { program?: Program; input?: typeof RAW; group?: Process[] }, onSleep?: () => void) => {
  let now = 0;
  const sent: string[] = [];
  const rex = {
    program: async () => state.program ?? { name: "zsh", pid: 7 },
    input: async () => state.input ?? RAW,
    sendText: async (_s: string, _b: string, text: string) => { sent.push(text); },
    sendKey: async (_s: string, _b: string, key: string) => { sent.push(`<${key}>`); },
  } as unknown as Rex;
  const clock = { now: () => now, sleep: async (ms: number) => { now += ms; onSleep?.(); } };
  const term = makeTerminal({ rex, processGroup: async () => state.group ?? [{ pid: 7, args: "-zsh" }], clock });
  return { term, sent, elapsed: () => now };
};

for (const args of ["-zsh", "/bin/zsh -il", "bash -il", "fish", "bash --login"]) {
  test(`${args} reading keys is at a prompt`, async () => {
    const { term } = terminal({ program: { name: args.replace(/^-/, "").split(" ")[0].split("/").at(-1), pid: 7 }, group: [{ pid: 7, args }] });
    assert.equal((await term.look(target)).atPrompt, true);
  });
}

for (const [what, state] of Object.entries({
  "another program": { program: { name: "node", pid: 7 }, input: LINE, group: [{ pid: 7, args: "node server.js" }] },
  "a shell builtin reading a line": { input: LINE },
  "a script waiting for a key": { program: { name: "bash", pid: 7 }, group: [{ pid: 7, args: "bash /tmp/ask.sh" }] },
  "a shell running a command string": { group: [{ pid: 7, args: "/bin/zsh -ic eval dev" }] },
  "a shell with a program in front of it": { group: [{ pid: 7, args: "zsh" }, { pid: 8, args: "vim notes" }] },
  "a shell that is gone from the process list": { group: [] },
  "an unknown program": { program: {} },
})) {
  test(`${what} is not at a prompt`, async () => {
    assert.equal((await terminal(state).term.look(target)).atPrompt, false);
  });
}

for (const [what, state] of Object.entries({
  "by name": { program: { name: "claude", pid: 7 }, group: [{ pid: 7, args: "/Users/me/.local/bin/claude --name api" }] },
  "inside a script": { program: { name: "sh", pid: 7 }, group: [{ pid: 7, args: "sh go.sh" }, { pid: 8, args: "/usr/local/bin/claude" }] },
  "under node": { program: { name: "node", pid: 7 }, group: [{ pid: 7, args: "node /lib/node_modules/@anthropic-ai/claude-code/cli.js" }] },
})) {
  test(`Claude is recognised ${what}`, async () => {
    assert.equal((await terminal(state).term.look(target)).claude, true);
  });
}

test("a program that only mentions claude is not Claude", async () => {
  const { term } = terminal({ program: { name: "tail", pid: 7 }, group: [{ pid: 7, args: "tail -f /logs/claude" }] });
  assert.equal((await term.look(target)).claude, false);
});

test("waitForPrompt returns once the prompt is back", async () => {
  const state = { input: LINE };
  let naps = 0;
  const { term, elapsed } = terminal(state, () => { if (++naps === 3) state.input = RAW; });
  assert.equal(await term.waitForPrompt(target, 10_000), true);
  assert.ok(elapsed() < 1_000);
});

test("waitForPrompt gives up at the limit", async () => {
  const { term, elapsed } = terminal({ input: LINE });
  assert.equal(await term.waitForPrompt(target, 5_000), false);
  assert.ok(elapsed() >= 5_000 && elapsed() < 5_500);
});

test("clearLine presses Ctrl+C, and type sends the text then Enter", async () => {
  const { term, sent } = terminal({});
  assert.equal(await term.clearLine(target), true);
  await term.type(target, "-v 'x'");
  assert.deepEqual(sent, ["<ctrl+c>", "-v 'x'", "<enter>"]);
});

test("output starts at the command that was just typed", () => {
  assert.deepEqual(outputSince("old\n$\n", "old\n$ npm test\nok\n$\n", "npm test", 100), { text: "$ npm test\nok\n$", complete: true });
});

test("output of a repeated command starts at the newest run", () => {
  const before = "$ echo hi\nhi\n$";
  assert.equal(outputSince(before, "$ echo hi\nhi\n$ echo hi\nhi\n$", "echo hi", 100).text, "$ echo hi\nhi\n$");
});

test("output is found when the shell redraws a tall prompt as one line", () => {
  assert.equal(outputSince("old\n\n~/code\n>", "old\n> ls\na\n\n~/code\n>", "ls", 100).text, "> ls\na\n\n~/code\n>");
});

test("output of a cleared screen is what is left on it", () => {
  assert.deepEqual(outputSince("a\nb\nc\n$", "$", "clear", 100), { text: "$", complete: false });
});

test("a long screen that was cleared returns what is left on it", () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n") + "\n$";
  assert.deepEqual(outputSince(before, "$", "clear", 100), { text: "$", complete: false });
});

test("old lines are not returned when the scrollback limit drops the first ones", () => {
  const old = ["secret echo hi", ...Array.from({ length: 20 }, (_, i) => `line ${i}`), "earlier echo hi", "a", "b", "c", "d", "e", "$"];
  const before = old.join("\n");
  const after = [...old.slice(3, -1), "$ echo hi", "hi", "$"].join("\n");
  assert.deepEqual(outputSince(before, after, "echo hi", 100), { text: "$ echo hi\nhi\n$", complete: true });
  assert.deepEqual(outputSince(before, after, "abbr", 100), { text: "$ echo hi\nhi\n$", complete: false });
});

test("nothing is returned when a line above the prompt changed", () => {
  const L = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  const before = [...L, "$"].join("\n");
  const after = [...L.slice(0, 3), "changed", ...L.slice(4), "$ ls", "a", "$"].join("\n");
  assert.deepEqual(outputSince(before, after, "ls", 100), { text: "", complete: false });
});

test("nothing is returned when a very tall prompt collapses among old lines", () => {
  const tall = Array.from({ length: 14 }, (_, i) => `prompt ${i}`);
  const before = ["secret", ...tall].join("\n");
  const after = ["secret", "> ls", "a", ...tall].join("\n");
  assert.deepEqual(outputSince(before, after, "ls", 100), { text: "", complete: false });
});

test("long output keeps the last lines and says it is cut", () => {
  assert.deepEqual(outputSince("$", "$ seq 4\n1\n2\n3\n4\n$", "seq 4", 2), { text: "4\n$", complete: false });
});

test("output with a transient prompt starts at the command, even if the output contains it", () => {
  assert.deepEqual(
    outputSince("old\n\n~/code\n>", "old\n> ls\napp.js\ndetails.md\n\n~/code\n>", "ls", 100),
    { text: "> ls\napp.js\ndetails.md\n\n~/code\n>", complete: true },
  );
});

test("only new lines are returned when the command is not found", () => {
  assert.deepEqual(outputSince("secret\n$", "secret\n$ expanded\nout\n$", "abbr", 100), { text: "$ expanded\nout\n$", complete: false });
});

for (const command of ["sudo !!", "echo !$", "!ls", "^a^b", 'echo "hi!"', "!(cd x)"]) {
  test(`${command} expands history`, () => {
    assert.equal(expandsHistory(command), true);
  });
}

for (const command of ["[ ! -f x ]", "[ a != b ]", "echo hi!", "npm test", "! (cd x)"]) {
  test(`${command} does not expand history`, () => {
    assert.equal(expandsHistory(command), false);
  });
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { hasChildren, processGroup, realRex, type Exec } from "../src/rex.ts";
import { realClaude } from "../src/claude.ts";
import { ExecError } from "../src/exec.ts";
import { resolveOnPath } from "../src/which.ts";

const recorder = (replies: Record<string, string>) => {
  const calls: string[][] = [];
  const exec: Exec = async (bin, args) => {
    calls.push([bin, ...args]);
    const key = Object.keys(replies).find((k) => args.join(" ").startsWith(k));
    return key === undefined ? "" : replies[key];
  };
  return { calls, exec };
};

const args = (calls: string[][]) => calls.map((c) => c.slice(1));

test("openTab passes the command after -- untouched, with no shell, and labels the pane", async () => {
  const { calls, exec } = recorder({ "window new": JSON.stringify({ window_id: "window:1", block_ids: ["block:1"] }) });
  const argv = ["claude", "--name", "api", "--", "--x 'y' $(id)\nnext"];
  const r = await realRex("/rex", exec).openTab({ session: "session:s", label: "api", cwd: "/code/api", argv });
  assert.deepEqual(r, { windowId: "window:1", blockId: "block:1" });
  assert.deepEqual(args(calls), [
    ["window", "new", "api", "-s", "session:s", "-c", "/code/api", "--focus=false", "--shell=none", "--json", "--", ...argv],
    ["block", "rename", "-s", "session:s", "block:1", "api"],
  ]);
});

test("blocks lists each pane with its tab and label, in Rex's order", async () => {
  const { exec } = recorder({
    "block ls": JSON.stringify({ blocks: [
      { block_id: "block:1", window_id: "window:1", label: "api" },
      { block_id: "block:2", window_id: "window:1", label: "shell" },
    ] }),
  });
  const map = await realRex("/rex", exec).blocks("session:s");
  assert.deepEqual([...map!], [
    ["block:1", { windowId: "window:1", label: "api" }],
    ["block:2", { windowId: "window:1", label: "shell" }],
  ]);
});

test("program reports the pane's foreground program and folder", async () => {
  const { calls, exec } = recorder({
    "block call": JSON.stringify({ child: { name: "login" }, foreground: { name: "node", cwd: "/code/api" } }),
  });
  assert.deepEqual(await realRex("/rex", exec).program("session:s", "block:1"), { name: "node", cwd: "/code/api" });
  assert.deepEqual(args(calls)[0], ["block", "call", "-s", "session:s", "-b", "block:1", "process"]);
});

test("program reports nothing when the pane has no foreground program", async () => {
  const { exec } = recorder({ "block call": JSON.stringify({ last_exit: 0 }) });
  assert.deepEqual(await realRex("/rex", exec).program("session:s", "block:1"), {});
});

test("blocks returns null when Rex says the session was not found", async () => {
  const exec: Exec = async () => { throw new ExecError('session target "x" not found', 3); };
  assert.equal(await realRex("/rex", exec).blocks("x"), null);
});

test("blocks passes other Rex errors through", async () => {
  const exec: Exec = async () => { throw new ExecError("timeout", 1); };
  await assert.rejects(realRex("/rex", exec).blocks("x"), /timeout/);
});

test("capture and closeBlock target the pane", async () => {
  const { calls, exec } = recorder({ capture: "screen\n" });
  const rex = realRex("/rex", exec);
  assert.equal(await rex.capture("session:s", "block:1"), "screen\n");
  await rex.closeBlock("session:s", "block:1");
  assert.deepEqual(args(calls), [
    ["capture", "-s", "session:s", "-b", "block:1", "--trim"],
    ["block", "close", "-s", "session:s", "block:1"],
  ]);
});

test("closeIfEmpty ends a session with no panes", async () => {
  const { calls, exec } = recorder({ "block ls": JSON.stringify({ blocks: [] }) });
  assert.equal(await realRex("/rex", exec).closeIfEmpty("session:s"), true);
  assert.deepEqual(args(calls), [
    ["block", "ls", "-s", "session:s", "--json", "--short=false"],
    ["kill", "session:s"],
  ]);
});

test("closeIfEmpty leaves a session that has a pane", async () => {
  const { calls, exec } = recorder({ "block ls": JSON.stringify({ blocks: [{ block_id: "block:1", window_id: "window:1" }] }) });
  assert.equal(await realRex("/rex", exec).closeIfEmpty("session:s"), false);
  assert.deepEqual(args(calls), [["block", "ls", "-s", "session:s", "--json", "--short=false"]]);
});

test("closeIfEmpty counts a missing session as gone", async () => {
  const exec: Exec = async () => { throw new ExecError("session target not found", 3); };
  assert.equal(await realRex("/rex", exec).closeIfEmpty("session:s"), true);
});

test("closeSession ends the session by id", async () => {
  const { calls, exec } = recorder({});
  await realRex("/rex", exec).closeSession("session:s");
  assert.deepEqual(args(calls), [["kill", "session:s"]]);
});

test("input reads the pane's input mode, taking a missing field as true", async () => {
  const { calls, exec } = recorder({ "block call": JSON.stringify({ echo: false }) });
  assert.deepEqual(await realRex("/rex", exec).input("session:s", "block:1"), { echo: false, canonical: true });
  assert.deepEqual(args(calls), [["block", "call", "-s", "session:s", "-b", "block:1", "input_mode"]]);
});

test("sendText and sendKey target the pane, with the text after --", async () => {
  const { calls, exec } = recorder({});
  const rex = realRex("/rex", exec);
  await rex.sendText("session:s", "block:1", "-x 'y'");
  await rex.sendKey("session:s", "block:1", "enter");
  assert.deepEqual(args(calls), [
    ["send", "-s", "session:s", "-b", "block:1", "--", "-x 'y'"],
    ["send-key", "-s", "session:s", "-b", "block:1", "enter"],
  ]);
});

test("capture can unwrap long lines", async () => {
  const { calls, exec } = recorder({});
  await realRex("/rex", exec).capture("session:s", "block:1", true);
  assert.deepEqual(args(calls), [["capture", "-s", "session:s", "-b", "block:1", "--trim", "--unwrap"]]);
});

test("processGroup lists the processes sharing the pid's group", async () => {
  const exec: Exec = async () => "  7   7 -zsh\n  8   7 vim a b\n  9   9 node x\n";
  assert.deepEqual(await processGroup(7, exec), [{ pid: 7, args: "-zsh" }, { pid: 8, args: "vim a b" }]);
  assert.deepEqual(await processGroup(5, exec), []);
});

test("focusBlock focuses the pane and asks a connected Rex app to show its tab", async () => {
  const { calls, exec } = recorder({
    "client ls": JSON.stringify({
      clients: [
        { client_id: "client:app", info: { kind: "app" }, connection_state: "connected" },
        { client_id: "client:cli", info: { kind: "cli" }, connection_state: "connected" },
        { client_id: "client:old", info: { kind: "app" }, connection_state: "disconnected" },
      ],
    }),
  });
  assert.equal(await realRex("/rex", exec).focusBlock("session:s", "block:1", "window:1"), "shown");
  assert.deepEqual(args(calls), [
    ["focus", "-s", "session:s", "block:1"],
    ["client", "ls", "--json"],
    ["-C", "client:app", "do", "session.select", "session_id=session:s", "window_id=window:1"],
  ]);
});

test("focusBlock reports when the Rex app does not accept actions", async () => {
  const exec: Exec = async (_bin, a) => {
    if (a[0] === "client") return JSON.stringify({ clients: [{ client_id: "client:app", info: { kind: "app" }, connection_state: "connected" }] });
    if (a[0] === "-C") throw new ExecError("Rex.app is not accepting actions. Turn on Remote Control in its Settings under General.", 1);
    return "";
  };
  assert.equal(await realRex("/rex", exec).focusBlock("session:s", "block:1", "window:1"), "app-locked");
});

test("focusBlock reports when no Rex app is connected", async () => {
  const exec: Exec = async (_bin, a) => (a[0] === "client" ? JSON.stringify({ clients: [] }) : "");
  assert.equal(await realRex("/rex", exec).focusBlock("session:s", "block:1", "window:1"), "no-app");
});

test("moveBlock, swapBlocks and zoomBlock map to rex move, swap and zoom", async () => {
  const { calls, exec } = recorder({});
  const rex = realRex("/rex", exec);
  await rex.moveBlock("session:s", "block:1", "below", "block:2", 30);
  await rex.moveBlock("session:s", "block:1", "right", "block:2");
  await rex.swapBlocks("session:s", "block:1", "block:2");
  await rex.zoomBlock("session:s", "block:1", true);
  await rex.zoomBlock("session:s", "block:1", false);
  assert.deepEqual(args(calls), [
    ["move", "-s", "session:s", "block:1", "below", "block:2", "--ratio", "30"],
    ["move", "-s", "session:s", "block:1", "right", "block:2"],
    ["swap", "-s", "session:s", "block:1", "block:2"],
    ["zoom", "-s", "session:s", "block:1", "--on"],
    ["zoom", "-s", "session:s", "block:1", "--off"],
  ]);
});

test("moveToNewTab moves the pane next to a temporary pane in a new tab, then closes the temporary pane", async () => {
  const { calls, exec } = recorder({ "window new": JSON.stringify({ window_id: "window:9", block_ids: ["block:tmp"] }) });
  assert.equal(await realRex("/rex", exec).moveToNewTab("session:s", "block:1", "api", "/code/api"), "window:9");
  assert.deepEqual(args(calls), [
    ["window", "new", "api", "-s", "session:s", "-c", "/code/api", "--focus=false", "--json"],
    ["move", "-s", "session:s", "block:1", "right", "block:tmp"],
    ["block", "close", "-s", "session:s", "block:tmp"],
  ]);
});

test("openTerminal as a split beside a pane runs no command when none is given", async () => {
  const { calls, exec } = recorder({ split: JSON.stringify({ block_ids: ["block:new"] }) });
  const r = await realRex("/rex", exec).openTerminal({
    session: "session:s", cwd: "/code", label: "shell", anchor: { blockId: "block:1", side: "below", ratio: 40 },
  });
  assert.deepEqual(r, { blockId: "block:new", windowId: undefined });
  assert.deepEqual(args(calls)[0], [
    "split", "-s", "session:s", "-b", "block:1", "--split=below", "-c", "/code", "--label", "shell", "--focus=false", "--json", "--ratio", "40",
  ]);
});

test("openTerminal as a new tab passes the command after -- through the login shell", async () => {
  const { calls, exec } = recorder({ "window new": JSON.stringify({ window_id: "window:2", block_ids: ["block:2"] }) });
  const argv = ["/bin/zsh", "-c", 'eval "$1"; exec "$0" -il', "/bin/zsh", "npm run dev"];
  const r = await realRex("/rex", exec).openTerminal({ session: "session:s", cwd: "/code", label: "dev", argv });
  assert.deepEqual(r, { blockId: "block:2", windowId: "window:2" });
  assert.deepEqual(args(calls), [
    ["window", "new", "dev", "-s", "session:s", "-c", "/code", "--focus=false", "--json", "--", ...argv],
    ["block", "rename", "-s", "session:s", "block:2", "dev"],
  ]);
});

test("sessions lists every session with its label", async () => {
  const { calls, exec } = recorder({
    ls: JSON.stringify({ sessions: [{ session_id: "session:a", label: "api" }, { session_id: "session:b", label: "web" }] }),
  });
  assert.deepEqual(await realRex("/rex", exec).sessions(), [{ id: "session:a", label: "api" }, { id: "session:b", label: "web" }]);
  assert.deepEqual(args(calls), [["ls", "--json"]]);
});

const created = JSON.stringify({ session_id: "session:new", initial_windows: [{ window_id: "window:1", block_ids: ["block:1"] }] });

test("newSession makes the command's pane the session's first tab and labels it", async () => {
  const { calls, exec } = recorder({ new: created });
  const argv = ["claude", "--", "hi"];
  const r = await realRex("/rex", exec).newSession({ label: "api", cwd: "/code/api", tab: "api-2", argv, noShell: true });
  assert.deepEqual(r, { session: "session:new", windowId: "window:1", blockId: "block:1" });
  assert.deepEqual(args(calls), [
    ["new", "api", "-c", "/code/api", "--window", "api-2", "--shell=none", "--json", "--", ...argv],
    ["block", "rename", "-s", "session:new", "block:1", "api-2"],
  ]);
});

test("newSession without a tab name or command keeps the plain shell tab", async () => {
  const { calls, exec } = recorder({ new: created });
  await realRex("/rex", exec).newSession({ label: "api", cwd: "/code/api" });
  assert.deepEqual(args(calls), [["new", "api", "-c", "/code/api", "--json"]]);
});

test("moveWindow transfers a tab to another session", async () => {
  const { calls, exec } = recorder({});
  await realRex("/rex", exec).moveWindow("window:1", "session:a", "session:b");
  assert.deepEqual(args(calls), [["window", "move", "window:1", "-s", "session:a", "--to", "session:b"]]);
});

test("claude.live parses agents --json", async () => {
  const rows = [{ pid: 1, name: "api", status: "idle", kind: "interactive" }];
  const { calls, exec } = recorder({ agents: JSON.stringify(rows) });
  assert.deepEqual(await realClaude("claude", exec).live(), rows);
  assert.deepEqual(calls[0], ["claude", "agents", "--json"]);
});

test("resolveOnPath finds an executable on PATH", () => {
  assert.equal(resolveOnPath("sh", "/nope:/bin"), "/bin/sh");
  assert.equal(resolveOnPath("/bin/sh", ""), "/bin/sh");
  assert.throws(() => resolveOnPath("no-such-binary-xyz", "/bin"), /not found on PATH/);
});

test("hasChildren is false only when pgrep finds no child processes", async () => {
  assert.equal(await hasChildren(10, async () => { throw new ExecError("", 1); }), false);
  assert.equal(await hasChildren(10, async () => "42\n"), true);
  assert.equal(await hasChildren(10, async () => { throw new ExecError("boom", 2); }), true);
  assert.equal(await hasChildren(undefined, async () => ""), true);
});

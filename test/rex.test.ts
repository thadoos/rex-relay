import { test } from "node:test";
import assert from "node:assert/strict";
import { realRex, relaySession, type Exec } from "../src/rex.ts";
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

test("openTab passes the command after -- untouched, with no shell", async () => {
  const { calls, exec } = recorder({ "window new": JSON.stringify({ window_id: "window:1", block_ids: ["block:1"] }) });
  const rex = realRex("/rex", exec);
  const argv = ["claude", "--name", "api", "--", "--x 'y' $(id)\nnext"];
  const r = await rex.openTab({ session: "session:s", label: "api", cwd: "/code/api", argv });
  assert.deepEqual(r, { windowId: "window:1" });
  assert.deepEqual(calls[0], [
    "/rex", "window", "new", "api", "-s", "session:s", "-c", "/code/api",
    "--focus=false", "--shell=none", "--json", "--", ...argv,
  ]);
});

test("windowIds lists the session's windows", async () => {
  const { exec } = recorder({
    "window ls": JSON.stringify({ session_id: "session:s", windows: [{ window_id: "window:1" }, { window_id: "window:2" }] }),
  });
  const ids = await realRex("/rex", exec).windowIds("session:s");
  assert.deepEqual([...ids!], ["window:1", "window:2"]);
});

test("capture and closeTab target the session and window", async () => {
  const { calls, exec } = recorder({ capture: "screen\n" });
  const rex = realRex("/rex", exec);
  assert.equal(await rex.capture("session:s", "window:1"), "screen\n");
  await rex.closeTab("session:s", "window:1");
  assert.deepEqual(calls[0].slice(1), ["capture", "-s", "session:s", "-w", "window:1", "--trim"]);
  assert.deepEqual(calls[1].slice(1), ["window", "close", "-s", "session:s", "window:1"]);
});

test("relaySession uses the session holding REX_BLOCK", async () => {
  const { calls, exec } = recorder({ "window ls": JSON.stringify({ session_id: "session:mine", windows: [] }) });
  const id = await relaySession({ REX_BLOCK: "block:b" }, realRex("/rex", exec), "/home");
  assert.equal(id, "session:mine");
  assert.deepEqual(calls[0].slice(1), ["window", "ls", "-s", "block:b", "--json"]);
});

test("relaySession without REX_BLOCK reuses a session labeled relay", async () => {
  const { calls, exec } = recorder({
    ls: JSON.stringify({ sessions: [{ session_id: "session:other", label: "x" }, { session_id: "session:r", label: "relay" }] }),
  });
  assert.equal(await relaySession({}, realRex("/rex", exec), "/home"), "session:r");
  assert.equal(calls.length, 1);
});

test("relaySession without REX_BLOCK creates the relay session when missing", async () => {
  const { calls, exec } = recorder({
    ls: JSON.stringify({ sessions: [] }),
    new: JSON.stringify({ session_id: "session:new" }),
  });
  assert.equal(await relaySession({}, realRex("/rex", exec), "/home"), "session:new");
  assert.deepEqual(calls[1].slice(1), ["new", "relay", "-c", "/home", "--json"]);
});

test("claude.live parses agents --json", async () => {
  const rows = [{ pid: 1, name: "api", status: "idle", kind: "interactive" }];
  const { calls, exec } = recorder({ agents: JSON.stringify(rows) });
  assert.deepEqual(await realClaude("claude", exec).live(), rows);
  assert.deepEqual(calls[0], ["claude", "agents", "--json"]);
});

test("windowIds returns null when Rex says the session was not found", async () => {
  const exec: Exec = async () => { throw new ExecError('session target "x" not found', 3); };
  assert.equal(await realRex("/rex", exec).windowIds("x"), null);
});

test("windowIds passes other Rex errors through", async () => {
  const exec: Exec = async () => { throw new ExecError("timeout", 1); };
  await assert.rejects(realRex("/rex", exec).windowIds("x"), /timeout/);
});

test("resolveOnPath finds an executable on PATH", () => {
  assert.equal(resolveOnPath("sh", "/nope:/bin"), "/bin/sh");
  assert.equal(resolveOnPath("/bin/sh", ""), "/bin/sh");
  assert.throws(() => resolveOnPath("no-such-binary-xyz", "/bin"), /not found on PATH/);
});

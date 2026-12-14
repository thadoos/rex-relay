import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { reportedThisTurn, stopDecision } from "../src/stop-hook.ts";

const prompt = (text: string) => ({ type: "user", message: { role: "user", content: text } });
const toolResult = () => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] } });
const send = (to: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "SendMessage", input: { to, message: "done" } }] } });
const say = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });

test("a turn that never messaged the relay has not reported", () => {
  assert.equal(reportedThisTurn([prompt("fix it"), say("fixed")], "me"), false);
});

test("a SendMessage to the relay after the latest prompt counts as reported", () => {
  assert.equal(reportedThisTurn([prompt("fix it"), send("me"), toolResult(), say("sent")], "me"), true);
});

test("a report from an earlier turn does not count for the next one", () => {
  assert.equal(reportedThisTurn([prompt("a"), send("me"), toolResult(), prompt("b"), say("done b")], "me"), false);
});

test("a message to some other session does not count", () => {
  assert.equal(reportedThisTurn([prompt("a"), send("api-2"), toolResult()], "me"), false);
});

test("stopDecision blocks the stop and tells the worker how to report", () => {
  const d = stopDecision({ stop_hook_active: false }, [prompt("a"), say("done")], "me");
  assert.equal(d?.decision, "block");
  assert.match(d!.reason, /SendMessage/);
  assert.match(d!.reason, /"me"/);
});

test("stopDecision lets the worker stop once it reported, or when the hook already fired", () => {
  assert.equal(stopDecision({ stop_hook_active: false }, [prompt("a"), send("me"), toolResult()], "me"), null);
  assert.equal(stopDecision({ stop_hook_active: true }, [prompt("a"), say("done")], "me"), null);
});

test("the hook script reads the transcript named in its input and prints the decision", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-hook-"));
  const transcript = join(dir, "t.jsonl");
  writeFileSync(transcript, [prompt("a"), say("done")].map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
  const out = execFileSync(process.execPath, [join(import.meta.dirname, "../src/stop-hook.ts"), "me"], {
    input: JSON.stringify({ transcript_path: transcript, stop_hook_active: false }),
    encoding: "utf8",
  });
  assert.equal(JSON.parse(out).decision, "block");
  const quiet = execFileSync(process.execPath, [join(import.meta.dirname, "../src/stop-hook.ts"), "me"], {
    input: JSON.stringify({ transcript_path: transcript, stop_hook_active: true }),
    encoding: "utf8",
  });
  assert.equal(quiet, "");
});

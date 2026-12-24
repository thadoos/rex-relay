import { expect, mock, test } from "claude-code/testing";

type Sent = { to: string; text: string };

const DIR = "/home/u/.claude/relay-reports/me/api";

const world = (on: any, replies: string[] = [], options: { isDelivered?: boolean; verdicts?: string[]; bytes?: string } = {}) => {
  const sent: Sent[] = [];
  const files = new Map<string, string>();
  const labelled: string[] = [];
  const reads: number[] = [];
  mock.clock(on, { now: 1000 });
  on("fs.write", (_: unknown, e: { path: string; text: string }) => {
    files.set(e.path, e.text);
    return { value: undefined };
  });
  on("fs.read", (_: unknown, e: { path: string; as?: string; offset?: number; length?: number }) => {
    if (e.as !== "bytes") return { value: files.get(e.path) };
    reads.push(e.length!);
    return { value: { base64: btoa(atob(options.bytes!).slice(e.offset!, e.offset! + e.length!)) } };
  });
  on("fs.list", (_: unknown, e: { path: string }) => ({
    value: [...files.keys()].filter((path) => path.startsWith(`${e.path}/`)).map((path) => ({ name: path.slice(e.path.length + 1), kind: "file", size: 1, mtimeMs: 0, isLink: false })),
  }));
  const reports = () => [...files.keys()].filter((path) => !path.endsWith("status.json")).sort().map((path) => JSON.parse(files.get(path)!));
  const status = () => JSON.parse(files.get(`${DIR}/status.json`) ?? "null");
  const asked: string[] = [];
  mock.env(on, { RELAY_NAME: "me", RELAY_WORKER: "api", HOME: "/home/u" });
  mock.store(on);
  on("session.id", () => ({ value: "s1" }));
  on("session.messages", () => ({ value: [{ role: "assistant", text: "API Error: overloaded", toolUses: [] }] }));
  on("ui.log", () => ({ value: undefined }));
  on("session.send", (_: unknown, e: Sent) => {
    sent.push(e);
    return options.isDelivered === false && sent.length === 1 ? { isDelivered: false, reason: "gone" } : { isDelivered: true };
  });
  on("model.complete", (_: unknown, e: { prompt: string; system?: string }) => {
    const isLabel = String(e.system).includes("status board");
    (isLabel ? labelled : asked).push(e.prompt);
    const text = isLabel ? options.verdicts?.shift() : replies.shift();
    return { value: text === undefined ? { isAnswered: false, reason: "empty-reply" } : { isAnswered: true, text } };
  });
  on("turn.start", (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }));
  on("turn.complete", (_: unknown, e: { answer: string }) => ({ text: e.answer }));
  on("turn.step", async function* (_: unknown, e: { turnId: string; index: number }) {
    return { turnId: e.turnId, index: e.index, answer: ["looking first", "all **done**\n\n```\nx <y> \"z\"\n```"][e.index], toolUses: [], stopReason: "end_turn", usage: null };
  });
  on("prompt.submit", (_: unknown, e: { text: string }) => ({ text: e.text }));
  on("session.receive", (_: unknown, e: { text: string }) => ({ text: e.text }));
  on("session.state", (_: unknown, e: { status: string }) => ({ status: e.status }));
  on("classic.PermissionRequest", () => ({}));
  on("session.end", () => ({}));
  return { sent, asked, labelled, files, reads, reports, status };
};

const step = async ($: any, index: number) => {
  for await (const _ of $.turn.step({ turnId: "t", index, model: "m", messageCount: 1 }));
};

const complete = ($: any, answer: string, reason = "answer") =>
  $.turn.complete({ answer, reason, isAborted: reason === "aborted", durationMs: 1, turnId: "t" });

const ask = ($: any, text: string) => $.prompt.submit({ text, origin: { kind: "composer" }, wait: false });

const fromRelay = (body: string) => `<cross-session-message from="uds:/tmp/a.sock" from-name="me">\n${body}\n</cross-session-message>`;

test("every text block of the turn is sent once, verbatim, under a header", async ($, on) => {
  const { sent } = world(on, ["NEW: Fix PDF export crash"]);
  await ask($, "the export crashes, fix it");
  await $.turn.start({ text: "the export crashes, fix it", turnId: "t" });
  await step($, 0);
  await step($, 1);
  await complete($, "all **done**\n\n```\nx <y> \"z\"\n```");
  expect(sent.length).toBe(1);
  expect(sent[0]?.to).toBe("me");
  expect(sent[0]?.text).toBe('# [api] Fix PDF export crash\n\nlooking first\n\nall **done**\n\n```\nx <y> "z"\n```');
});

test("the title is kept on follow-ups, changes on a new task and survives a failed title call", async ($, on) => {
  const { sent, asked } = world(on, ["NEW: Fix PDF export crash", "KEEP", "NEW: Add dark mode to the settings screen right now please and thanks"]);
  await ask($, "fix the export");
  await complete($, "a");
  await $.session.receive({ origin: { kind: "peer" }, text: fromRelay("yes commit") });
  await complete($, "b");
  await ask($, "new task: dark mode");
  await complete($, "c");
  await ask($, "another");
  await complete($, "d");
  const titles = sent.map((s) => s.text.split("\n")[0]);
  expect(titles[0]).toBe("# [api] Fix PDF export crash");
  expect(titles[1]).toBe("# [api] Fix PDF export crash");
  expect(titles[2]).toBe("# [api] Add dark mode to the settings screen right now");
  expect(titles[3]).toBe(titles[2]);
  expect(asked[1]).toContain("yes commit");
});

test("the first instruction names the task even when no prompt event carried it", async ($, on) => {
  const { sent } = world(on);
  await $.turn.start({ text: "look at the flaky test in the payments module and fix it please", turnId: "t" });
  await complete($, "ok");
  expect(sent[0]?.text).toBe("# [api] look at the flaky test in the payments module\n\nok");
});

test("interrupted, failed and empty turns send a notice", async ($, on) => {
  const { sent } = world(on);
  await complete($, "half an ans", "aborted");
  await complete($, "", "error");
  await complete($, "");
  expect(sent[0]?.text).toContain("Interrupted in tab api");
  expect(sent[0]?.text).toContain("half an ans");
  expect(sent[1]?.text).toContain("API error");
  expect(sent[1]?.text).toContain("API Error: overloaded");
  expect(sent[2]?.text).toContain("ended without a reply");
});

test("a subagent's turn is not forwarded", async ($, on) => {
  const { sent } = world(on);
  await $.turn.complete({ answer: "sub", reason: "answer", isAborted: false, durationMs: 1, turnId: "t", agentId: "a1" });
  expect(sent.length).toBe(0);
});

test("a permission wait is announced once with what is asked", async ($, on) => {
  const { sent } = world(on);
  await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command: "git push" } });
  await $.session.state({ status: "waiting", waitingFor: "permission prompt" });
  await $.session.state({ status: "waiting", waitingFor: "permission prompt" });
  await $.session.state({ status: "busy" });
  expect(sent.length).toBe(1);
  expect(sent[0]?.text).toContain("Waiting for you (permission prompt). Answer it in tab api.");
  expect(sent[0]?.text).toContain("git push");
});

test("a question is announced with its options, and an open dialog is not a wait", async ($, on) => {
  const { sent } = world(on);
  await $.session.state({ status: "waiting", waitingFor: "dialog open" });
  expect(sent.length).toBe(0);
  await $.classic.PermissionRequest({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Which colour?", options: [{ label: "Red" }, { label: "Blue" }] }] } });
  await $.session.state({ status: "waiting", waitingFor: "input needed" });
  expect(sent[0]?.text).toContain("Which colour?\n- Red\n- Blue");
});

test("an undelivered reply is followed by a short notice", async ($, on) => {
  const { sent } = world(on, [], { isDelivered: false });
  await complete($, "long answer");
  expect(sent.length).toBe(2);
  expect(sent[1]?.text).toContain("could not be forwarded");
});

test("the model cannot message the relay a second copy, by name or address", async ($, on) => {
  const { sent } = world(on);
  await $.session.receive({ origin: { kind: "peer" }, text: fromRelay("hi") });
  for (const to of ["me", "uds:/tmp/a.sock"]) {
    const refused = await $.session.send({ to, text: "done", origin: { kind: "model" } });
    expect(refused.isDelivered).toBe(false);
  }
  await $.session.send({ to: "other", text: "done", origin: { kind: "model" } });
  expect(sent.map((s) => s.to)).toEqual(["other"]);
});

const verdict = (state: string, summary: string, resolved: string[] = []) => JSON.stringify({ state, summary, resolved });

test("a reply is stored with the label and the status follows the turn", async ($, on) => {
  const { reports, status } = world(on, [], { verdicts: [verdict("needs-you", "retry POSTs too?")] });
  await $.turn.start({ text: "add retries", turnId: "t" });
  expect(status()).toEqual({ working: true, at: 1000 });
  await complete($, "Should POSTs retry?");
  expect(status()).toEqual({ working: false, at: 1000 });
  expect(reports()).toEqual([{ id: "000000000001000-0001", at: 1000, title: "add retries", body: "Should POSTs retry?", state: "needs-you", summary: "retry POSTs too?", resolved: false, files: [] }]);
});

test("a garbled label means the reply needs the user and resolves nothing", async ($, on) => {
  const { reports } = world(on, [], { verdicts: [verdict("needs-you", "which one?"), "no idea"] });
  await complete($, "which one?");
  await ask($, "the first");
  await complete($, "ok then");
  expect(reports().map((r: any) => [r.state, r.resolved])).toEqual([["needs-you", false], ["needs-you", false]]);
});

test("a question closes only after the user has said something", async ($, on) => {
  const id = "000000000001000-0001";
  const { reports, labelled } = world(on, [], { verdicts: [verdict("needs-you", "which?"), verdict("done", "a", [id]), verdict("done", "b", [id])] });
  await complete($, "which one?");
  await complete($, "still waiting");
  expect(reports()[0].resolved).toBe(false);
  await $.session.receive({ origin: { kind: "peer" }, text: fromRelay("the first") });
  await complete($, "done");
  expect(reports()[0].resolved).toBe(true);
  expect(labelled.at(-1)).toContain("the first");
});

test("a failed turn is recorded without a model call and closed by the next good one", async ($, on) => {
  const { reports, labelled } = world(on, [], { verdicts: [verdict("done", "fixed")] });
  await complete($, "", "error");
  expect(labelled.length).toBe(0);
  expect(reports()[0].state).toBe("failed");
  await complete($, "fixed");
  expect(reports()[0].resolved).toBe(true);
});

test("a wait is recorded and resolved when the worker stops waiting", async ($, on) => {
  const { reports } = world(on);
  await $.classic.PermissionRequest({ tool_name: "Bash", tool_input: { command: "git push" } });
  await $.session.state({ status: "waiting", waitingFor: "permission prompt" });
  expect(reports()[0]).toMatchObject({ state: "waiting", summary: "approve Bash", resolved: false });
  await $.session.state({ status: "busy" });
  expect(reports()[0].resolved).toBe(true);
});

test("a question followed by an empty final step is still classified", async ($, on) => {
  const { reports, labelled } = world(on, [], { verdicts: [verdict("needs-you", "retry POSTs?")] });
  await $.turn.start({ text: "add retries", turnId: "t" });
  await step($, 0);
  await complete($, "");
  expect(labelled.length).toBe(1);
  expect(reports()[0].state).toBe("needs-you");
});

const PNG = "iVBORw0KGgoAAAAN";
const TEXT = "aGVsbG8gd29ybGQh";

const zipOf = (name: string) => `PK\x03\x04PK\x01\x02${"\0".repeat(24)}${String.fromCharCode(name.length)}${"\0".repeat(17)}${name}`;

const sharing = (on: any, bytes: string, locate = (path: string) => (path.startsWith("/") ? path : `/work/${path}`), gitExitCode = 0) => {
  const held = world(on, [], { bytes });
  const copied: { from: string; to: string }[] = [];
  on("session.cwd", () => ({ value: "/work/blender/scripts" }));
  on("session.root", () => ({ value: "/work" }));
  on("process.run", () => ({ value: { exitCode: gitExitCode, stdout: gitExitCode === 0 ? "worktree /work\nHEAD a\n\nworktree /work-tree\nHEAD b\n" : "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } }));
  on("tool.check", () => ({ decision: "allow" }));
  on("fs.stat", (_: unknown, e: { path: string }) => {
    const isLink = e.path.endsWith("link.png");
    const realPath = locate(e.path);
    return { value: { kind: isLink ? "other" : "file", size: atob(bytes).length, mtimeMs: 5, isLink, realPath } };
  });
  on("fs.copy", (_: unknown, e: { from: string; to: string }) => {
    copied.push(e);
    return { value: undefined };
  });
  return { ...held, copied };
};

const share = ($: any, path = "/tmp/shot.png") => $.tool.call({ tool: "mcp__relay-worker__share_file", path, caption: "Home" });
const runApproved = async ($: any, path: string) => {
  await $.tool.check({ tool: "mcp__relay-worker__share_file", input: { path } });
  return $.tool.run({ tool: "mcp__relay-worker__share_file", tool_use_id: "t", path, caption: "Home" });
};

test("a file outside the project and temp folders needs approval", async ($, on) => {
  const { copied } = sharing(on, PNG);
  const check = (path: string) => $.tool.check({ tool: "mcp__relay-worker__share_file", input: { path } });
  expect((await check("/home/u/Documents/tax.png")).decision).toBe("ask");
  expect((await check("/workshop/shot.png")).decision).toBe("ask");
  expect((await check("/work/shot.png")).decision).toBe("allow");
  expect((await check("/tmp/shot.png")).decision).toBe("allow");
  expect(copied).toEqual([]);
});

test("a repo file is allowed from any folder of the repo and its worktrees", async ($, on) => {
  sharing(on, PNG);
  const check = (path: string) => $.tool.check({ tool: "mcp__relay-worker__share_file", input: { path } });
  expect((await check("/work/blender/out/sheet.png")).decision).toBe("allow");
  expect((await check("/work-tree/out/sheet.png")).decision).toBe("allow");
  expect((await check("/work-trees/sheet.png")).decision).toBe("ask");
});

test("without git, only the project folder is allowed", async ($, on) => {
  sharing(on, PNG, undefined, 128);
  const check = (path: string) => $.tool.check({ tool: "mcp__relay-worker__share_file", input: { path } });
  expect((await check("/work/out/a.png")).decision).toBe("allow");
  expect((await check("/work-tree/a.png")).decision).toBe("ask");
});

test("a file that moves outside after the check is not copied", async ($, on) => {
  let looks = 0;
  const { copied } = sharing(on, PNG, (path) => {
    if (path !== "/tmp/moved.png") return path;
    looks += 1;
    return looks > 1 ? "/home/u/Documents/tax.png" : path;
  });
  expect(JSON.stringify(await share($, "/tmp/moved.png"))).toContain("was not approved");
  expect(copied).toEqual([]);
});

test("a shared file is listed and recorded once, in this turn's report", async ($, on) => {
  const { sent, copied, reports } = sharing(on, PNG);
  await share($);
  await complete($, "here");
  await complete($, "more");
  expect(sent[0]?.text).toMatch(/Home\nAttached file: \/home\/u\/\.claude\/relay-attachments\/1000-\d+-shot\.png$/);
  expect(sent[1]?.text).not.toContain("Attached file:");
  expect(copied.length).toBe(1);
  expect(reports()[0].files).toEqual([{ path: copied[0]?.to, caption: "Home", size: 12, mtimeMs: 5 }]);
  expect(reports()[1].files).toEqual([]);
});

for (const [label, path, bytes, reason] of [
  ["a png holding text", "/tmp/shot.png", TEXT, "its content is not png"],
  ["a secret-looking name", "/tmp/.env.txt", TEXT, "holds secrets"],
  ["an unknown type", "/tmp/a.exe", TEXT, "only these types can be shared"],
  ["a link", "/tmp/link.png", PNG, "it is a link"],
  ["a relative path", "shot.png", PNG, "the path must be absolute"],
  ["a named env file", "/work/prod.env.txt", TEXT, "holds secrets"],
  ["an env.txt", "/work/env.txt", TEXT, "holds secrets"],
  ["text with an env secret", "/work/notes.txt", btoa("NAME=app\nSTRIPE_SECRET_KEY=sk_live_12345678\n"), "holds secrets"],
  ["text with a database login", "/work/notes.md", btoa("DATABASE_URL=postgres://admin:hunter22@db/app"), "holds secrets"],
  ["text with a JSON key", "/work/a.txt", btoa('{"apiKey": "abcd1234efgh"}'), "holds secrets"],
  ["text with a YAML password", "/work/a.txt", btoa("password: hunter2222"), "holds secrets"],
  ["an env password with a comment", "/work/a.txt", btoa("DB_PASSWORD=hunter2222 # prod"), "holds secrets"],
  ["an env password with spaces", "/work/a.txt", btoa('DB_PASSWORD="my pass phrase here"'), "holds secrets"],
  ["a YAML password with a comment", "/work/a.txt", btoa("password: hunter2222 # prod"), "holds secrets"],
  ["text with a bearer header", "/work/a.txt", btoa("Authorization: Bearer abcdefgh1234"), "holds secrets"],
  ["text with a GitHub token", "/work/a.txt", btoa(`key ghp_${"a".repeat(24)}`), "holds secrets"],
] as const) {
  test(`${label} is not shared or copied`, async ($, on) => {
    const { sent, copied } = sharing(on, bytes);
    expect(JSON.stringify(await share($, path))).toContain(reason);
    await complete($, "here");
    expect(copied).toEqual([]);
    expect(sent[0]?.text).not.toContain("Attached file:");
  });
}

test("a zip with an env file is not shared or copied, even when approved", async ($, on) => {
  const { sent, copied } = sharing(on, btoa(zipOf("app/.env")));
  expect(JSON.stringify(await runApproved($, "/work/app.zip"))).toContain("holds secrets");
  await complete($, "here");
  expect(copied).toEqual([]);
  expect(sent[0]?.text).not.toContain("Attached file:");
});

test("a zip always needs approval", async ($, on) => {
  const { copied } = sharing(on, btoa(zipOf("app/index.html")));
  expect(JSON.stringify(await $.tool.run({ tool: "mcp__relay-worker__share_file", tool_use_id: "t", path: "/work/app.zip", caption: "Home" }))).toContain("was not approved");
  expect(copied).toEqual([]);
  const check = (path: string) => $.tool.check({ tool: "mcp__relay-worker__share_file", input: { path } });
  expect((await check("/tmp/app.zip")).decision).toBe("ask");
  expect((await check("/work/app.zip")).decision).toBe("ask");
});

test("a secret past the first 4 MB is found", async ($, on) => {
  const { copied, reads } = sharing(on, btoa(`${"x\n".repeat(2_500_000)}API_KEY=abcdefgh1234`));
  expect(JSON.stringify(await share($, "/work/big.txt"))).toContain("holds secrets");
  expect(copied).toEqual([]);
  expect(reads.every((length) => length <= 4 * 1024 * 1024)).toBe(true);
});

for (const [path, bytes] of [
  ["/work/app.zip", btoa(zipOf("app/index.html"))],
  ["/work/notes.md", TEXT],
  ["/work/page.html", btoa('<style>:root{\n  --token-color: #1a2b3c4d;\n}</style>\n<p>Reset your password: see settings</p>')],
] as const) {
  test(`a clean file is shared once allowed: ${path}`, async ($, on) => {
    const { copied } = sharing(on, bytes);
    await runApproved($, path);
    expect(copied.length).toBe(1);
  });
}

test("a stopped worker writes nothing more", async ($, on) => {
  const { files } = world(on);
  files.set(`${DIR}/stopped`, "");
  await $.turn.start({ text: "add retries", turnId: "t" });
  await complete($, "half", "aborted");
  expect([...files.keys()]).toEqual([`${DIR}/stopped`]);
});

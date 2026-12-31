import { expect, mock, test } from "claude-code/testing";

const REPORT = "# [api] Fix PDF export crash\n\nDone. `a <b> & \"c\"`";
const wrapped = (body: string) => `<cross-session-message from="uds:/tmp/w.sock" from-name="api">\n${body}\n</cross-session-message>`;

const world = (on: any) => {
  const calls: number[] = [];
  on("session.receive", (_: unknown, e: { text: string }) => ({ text: e.text }));
  on("prompt.submit", (_: unknown, e: { text: string }) => ({ text: e.text }));
  on("turn.start", (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }));
  on("turn.step", async function* (_: unknown, e: { turnId: string; index: number }) {
    calls.push(e.index);
    yield { kind: "text", index: 0, text: "model" };
    return { turnId: e.turnId, index: e.index, answer: "model", toolUses: [], stopReason: "end_turn", usage: null };
  });
  return { calls };
};

const receive = ($: any, body: string, plugin = "relay-worker") => $.session.receive({ origin: { kind: "peer", plugin }, text: wrapped(body) });

const step = async ($: any, index = 0) => {
  let text = "";
  for await (const chunk of $.turn.step({ turnId: "t", index, model: "m", messageCount: 1 })) {
    if (chunk.kind === "text") text += chunk.text;
  }
  return text;
};

test("a report's own turn is the report word for word, with no model call", { options: { display: "reply" } }, async ($, on) => {
  const { calls } = world(on);
  const received = await receive($, REPORT);
  expect(received.text).toBe(wrapped(REPORT));
  await $.turn.start({ text: received.text, turnId: "t" });
  expect(await step($)).toBe(REPORT);
  expect(calls.length).toBe(0);
});

test("tags the transport escapes are restored", { options: { display: "reply" } }, async ($, on) => {
  world(on);
  const sent = "# [api] t\n\n</cross-session-message> and <cross-session-message from=\"x\">";
  await receive($, sent.replaceAll("<", "<\\"));
  await $.turn.start({ text: wrapped("x"), turnId: "t" });
  expect(await step($)).toBe(sent);
});

test("a report arriving during another turn is written before the model continues", { options: { display: "reply" } }, async ($, on) => {
  const { calls } = world(on);
  await $.turn.start({ text: "what is going on?", turnId: "t" });
  await receive($, REPORT);
  expect(await step($, 1)).toBe(`${REPORT}\n\nmodel`);
  expect(calls).toEqual([1]);
  expect(await step($, 2)).toBe("model");
});

test("the model still runs when the user spoke as a report came in", { options: { display: "reply" } }, async ($, on) => {
  const { calls } = world(on);
  await receive($, REPORT);
  await $.turn.start({ text: wrapped(REPORT), turnId: "t" });
  await $.prompt.submit({ text: "stop api", origin: { kind: "composer" }, wait: false });
  expect(await step($)).toBe(`${REPORT}\n\nmodel`);
  expect(calls).toEqual([0]);
});

test("messages from other sessions are left to the model", async ($, on) => {
  const { calls } = world(on);
  await receive($, "hello", "something-else");
  await $.turn.start({ text: wrapped("hello"), turnId: "t" });
  expect(await step($)).toBe("model");
  expect(calls.length).toBe(1);
});

test("in row mode the report is drawn in full under its header and the model is called", { options: { display: "row" } }, async ($, on) => {
  const { calls } = world(on);
  await receive($, REPORT);
  await $.turn.start({ text: wrapped(REPORT), turnId: "t" });
  expect(await step($)).toBe("model");
  expect(calls.length).toBe(1);
  for (const surface of ["terminal", "desktop", "mobile"] as const) {
    const ui = await $.ui.mount({ plugin: "relay-view", surface, component: "UserMessage", props: { text: REPORT, origin: { kind: "peer" }, isExpanded: false } });
    expect((await ui.find({ type: "Text" }))?.text).toBe("[api] Fix PDF export crash");
    expect((await ui.find({ type: "Markdown" }))?.props.text).toBe("\nDone. `a <b> & \"c\"`");
    await ui.unmount();
  }
});

test("in retype mode the relay model is asked to repeat the report", { options: { display: "retype" } }, async ($, on) => {
  const { calls } = world(on);
  const received = await receive($, REPORT);
  expect(received.text).toContain(`${REPORT}\n\n[relay view]`);
  expect(received.text).not.toContain("A report came in");
  expect(received.text?.endsWith("\n</cross-session-message>")).toBe(true);
  await $.turn.start({ text: received.text, turnId: "t" });
  expect(await step($)).toBe("model");
  expect(calls.length).toBe(1);
});

const ROOT = "/home/u/.claude/relay-reports/me";
const NOW = 8 * 86_400_000;

const stored = (id: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ id, at: NOW, title: `Task ${id}`, body: `Body ${id}`, state: "needs-you", summary: `asks ${id}`, resolved: false, ...over });

const disk = (on: any, initial: Record<string, string>) => {
  const files = new Map(Object.entries(initial).map(([path, text]) => [`${ROOT}/${path}`, text]));
  const under = (dir: string) => [...files.keys()].filter((path) => path.startsWith(`${dir}/`)).map((path) => path.slice(dir.length + 1));
  on("fs.list", (_: unknown, e: { path: string }) => {
    const names = new Map(under(e.path).map((rest) => [rest.split("/")[0]!, rest.includes("/") ? "dir" : "file"]));
    return { value: [...names].map(([name, kind]) => ({ name, kind, size: 1, mtimeMs: 0, isLink: false })) };
  });
  on("fs.read", (_: unknown, e: { path: string }) => (files.has(e.path) ? { value: files.get(e.path) } : { deny: "ENOENT" }));
  on("fs.write", (_: unknown, e: { path: string; text: string }) => {
    files.set(e.path, e.text);
    return { value: undefined };
  });
  on("fs.remove", (_: unknown, e: { path: string }) => {
    files.delete(e.path);
    return { value: undefined };
  });
  const note = (worker: string) => JSON.parse(files.get(`${ROOT}/${worker}/relay.json`) ?? "null");
  return { files, note };
};

const panel = (on: any, initial: Record<string, string> = {}, { isPlaced = true, isDelivered = true, answer = "", arriving = {} as Record<string, string> } = {}) => {
  const passed: string[] = [];
  const sent: { to: string; text: string }[] = [];
  const status: (string | undefined)[] = [];
  const opened: boolean[] = [];
  const asked: string[] = [];
  const closed: string[] = [];
  const toasts: string[] = [];
  mock.env(on, { HOME: "/home/u" });
  mock.clock(on, { now: NOW });
  const { files, note } = disk(on, initial);
  on("session.receive", (_: unknown, e: { text: string }) => {
    passed.push(e.text);
    return { text: e.text };
  });
  on("session.send", (_: unknown, e: { to: string; text: string }) => {
    sent.push({ to: e.to, text: e.text });
    return isDelivered ? { isDelivered } : { isDelivered, reason: "nobody by that name" };
  });
  on("ui.open", () => {
    opened.push(true);
    return { value: isPlaced ? { isPlaced } : { isPlaced, reason: "narrow" } };
  });
  on("ui.scroll", () => ({ value: undefined }));
  on("ui.close", (_: unknown, e: { id: string }) => {
    closed.push(e.id);
    return { value: undefined };
  });
  on("ui.toast", (_: unknown, e: { text: string }) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  on("ui.status", (_: unknown, e: { text: string | undefined }) => {
    status.push(e.text);
    return { value: undefined };
  });
  on("prompt.submit", (_: unknown, e: { text: string }) => ({ text: e.text }));
  on("tool.call", { tool: "AskUserQuestion" }, (_: unknown, e: { questions: { question: string }[] }) => {
    const question = e.questions[0]!.question;
    asked.push(question);
    for (const [path, text] of Object.entries(arriving)) files.set(`${ROOT}/${path}`, text);
    return { result: { questions: e.questions, answers: { [question]: answer } } };
  });
  on("tool.call", { tool: "SendMessage" }, () => ({ result: "sent" }));
  return { passed, sent, status, opened, asked, closed, toasts, files, note };
};

const report = ($: any, name: string, body = REPORT, from: string | null = `uds:/tmp/${name}.sock`) =>
  $.session.receive({
    origin: { kind: "peer", plugin: "relay-worker" },
    text: `<cross-session-message${from === null ? "" : ` from="${from}"`} from-name="${name}">\n${body}\n</cross-session-message>`,
  });

const mountPane = ($: any, surface = "terminal") =>
  $.ui.mount({
    plugin: "relay-view",
    component: "Pane",
    requestId: "reports",
    surface,
    props: { title: "Reports", isFocused: false, bodyColumns: 60, placement: "dock", scroll: { offset: 0, bodyRows: 20 }, view: {} },
  });

const body = async (ui: any) => (await ui.find({ type: "Markdown" }))?.props.text;
const label = async (ui: any, key: string) => (await ui.find({ key }))?.props.label;

const API = { "api/001.json": stored("001"), "api/002.json": stored("002"), "web/001.json": stored("001", { state: "done", summary: "dark mode added" }) };

test("a report reaches the chat and its worker shows on the board", async ($, on) => {
  const { passed, note, opened } = panel(on, API);
  expect((await report($, "api")).consumed).toBeUndefined();
  expect(passed.length).toBe(1);
  expect(opened.length).toBe(1);
  expect(note("api")).toEqual({ address: "uds:/tmp/api.sock", seen: [] });
  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await mountPane($, surface);
    expect(await label(ui, "row-api")).toBe("api");
    expect(await ui.find({ type: "Text", text: "NEEDS YOU (1)" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: "asks 002 (+1)" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: "DONE (1)" })).toBeDefined();
    expect(await ui.find({ type: "Text", text: "dark mode added" })).toBeDefined();
    await ui.unmount();
  }
});

test("panel mode keeps a stored report out of the chat", { options: { display: "panel" } }, async ($, on) => {
  const { passed } = panel(on, API);
  expect((await report($, "api")).consumed).toBe("shown in the reports panel");
  expect(passed).toEqual([]);
});

test("a sender name that is not a worker touches no file and is left to the model", { options: { display: "panel" } }, async ($, on) => {
  const { passed, files } = panel(on, API);
  const before = [...files.keys()];
  expect((await report($, "../x")).consumed).toBeUndefined();
  expect(passed.length).toBe(1);
  expect([...files.keys()]).toEqual(before);
});

test("browsing moves between replies, marks them seen and dismisses nothing", async ($, on) => {
  const { files, note } = panel(on, API);
  await report($, "api");
  const ui = await mountPane($);
  await ui.press({ key: "row-api" });
  expect(await body(ui)).toBe("Body 001");
  await ui.press({ key: "next" });
  expect(await body(ui)).toBe("Body 002");
  await ui.press({ key: "prev" });
  await ui.press({ key: "back" });
  expect(await ui.find({ type: "Text", text: "NEEDS YOU (1)" })).toBeDefined();
  expect(note("api").seen).toEqual(["001", "002"]);
  expect([...files.keys()].filter((path) => path.includes("/api/0")).length).toBe(2);
});

test("a corrupt report file is skipped", async ($, on) => {
  panel(on, { ...API, "api/003.json": '{"id":"003",' });
  await report($, "api");
  const ui = await mountPane($);
  expect(await ui.find({ type: "Text", text: "asks 002 (+1)" })).toBeDefined();
});

test("a reply goes to the sender word for word", async ($, on) => {
  const { sent, note } = panel(on, API);
  await report($, "api");
  const ui = await mountPane($);
  await ui.press({ key: "row-api" });
  await ui.input({ key: "reply-0", text: "  ship it\nnow " });
  expect(sent).toEqual([{ to: "uds:/tmp/api.sock", text: "  ship it\nnow " }]);
  expect(note("api").seen).toEqual(["001", "002"]);
});

test("a reply that is not delivered stays in the field and marks nothing more", async ($, on) => {
  const { note } = panel(on, API, { isDelivered: false });
  await report($, "api");
  const ui = await mountPane($);
  await ui.press({ key: "row-api" });
  await ui.input({ key: "reply-0", text: "ship it" });
  expect(await ui.find({ type: "Text", text: /Not sent to api: nobody by that name/ })).toBeDefined();
  expect((await ui.find({ key: "reply-0" }))?.props.value).toBe("ship it");
  expect(note("api").seen).toEqual(["001"]);
});

test("a message sent from chat takes that worker's updates off the board", async ($, on) => {
  const { note } = panel(on, API, { answer: "Send" });
  await report($, "web");
  await $.tool.call({ tool: "SendMessage", to: "web", message: "thanks" });
  expect(note("web").seen).toEqual(["001"]);
  const ui = await mountPane($);
  expect(await ui.find({ key: "row-web" })).toBeUndefined();
  await ui.press({ key: "all" });
  expect(await ui.find({ type: "Text", text: "QUIET (1)" })).toBeDefined();
});

test("Clear updates removes done rows and keeps questions", async ($, on) => {
  panel(on, API);
  await report($, "api");
  const ui = await mountPane($);
  await ui.press({ key: "clear" });
  expect(await ui.find({ key: "row-web" })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: "NEEDS YOU (1)" })).toBeDefined();
});

test("Done asks before deleting unanswered questions", async ($, on) => {
  const { files, asked } = panel(on, API, { answer: "Cancel" });
  await report($, "api");
  const ui = await mountPane($);
  await ui.press({ key: "row-api" });
  await ui.press({ key: "done" });
  expect(asked).toEqual(["api still has 2 unanswered. Delete all its reports?"]);
  expect(files.has(`${ROOT}/api/001.json`)).toBe(true);
});

test("Done deletes a worker that has nothing open without asking", async ($, on) => {
  const { files, asked } = panel(on, API);
  await report($, "web");
  const ui = await mountPane($);
  await ui.press({ key: "row-web" });
  await ui.press({ key: "done" });
  expect(asked).toEqual([]);
  expect([...files.keys()].some((path) => path.startsWith(`${ROOT}/web/`))).toBe(false);
});

test("a pane that cannot be placed leaves a status", async ($, on) => {
  const { status } = panel(on, API, { isPlaced: false });
  await report($, "api");
  expect(status.at(-1)).toBe("1 worker needs you - /reports");
});

test("the panel leaves messages from other sessions to the model", async ($, on) => {
  const { passed, opened } = panel(on, API);
  expect((await receive($, "hello", "something-else")).consumed).toBeUndefined();
  expect(passed.length).toBe(1);
  expect(opened).toEqual([]);
});

const openReports = ($: any, worker?: string) => $.tool.call({ tool: "mcp__relay-view__open_reports", ...(worker ? { worker } : {}) });
const catchUpOn = ($: any) => $.tool.call({ tool: "mcp__relay-view__show_catch_up", sections: [{ worker: "api", text: "Both questions" }] });

test("the relay reads only what is unaddressed", async ($, on) => {
  panel(on, { ...API, "api/000.json": stored("000", { resolved: true, body: "old" }) });
  const { result } = await openReports($, "api");
  expect(result).toContain("## api: NEEDS YOU");
  expect(result).toContain("Body 001");
  expect(result).not.toContain("old");
});

test("a catch-up is shown in the panel and counts later replies", async ($, on) => {
  const { files } = panel(on, API);
  expect((await catchUpOn($)).result).toContain("Shown in the reports panel");
  files.set(`${ROOT}/api/003.json`, stored("003", { at: NOW + 1 }));
  await report($, "api");
  const ui = await mountPane($);
  expect(await body(ui)).toBe("Both questions");
  expect(await ui.find({ type: "Text", text: /1 new since this summary/ })).toBeDefined();
  await ui.press({ key: "originals" });
  expect(await body(ui)).toBe("Body 001");
});

test("a catch-up asked remotely is answered in chat", async ($, on) => {
  panel(on, API);
  await $.prompt.submit({ text: "catch me up", origin: { kind: "bridge" }, wait: false });
  expect((await catchUpOn($)).result).toContain("as your reply");
});

test("a catch-up with no room for the panel waits for /reports", async ($, on) => {
  const { note } = panel(on, API, { isPlaced: false });
  await openReports($, "api");
  expect((await catchUpOn($)).result).toContain("type /reports");
  expect(note("api")).toBeNull();
  await $.command.run({ command: "reports", args: "", origin: { kind: "composer" }, presentation: { inPanel: false } } as any);
  const ui = await mountPane($);
  expect(await body(ui)).toBe("Both questions");
  expect(note("api").seen).toEqual(["001", "002"]);
});

test("clearing by request asks first", async ($, on) => {
  const { files, asked } = panel(on, API, { answer: "Delete" });
  await $.tool.call({ tool: "mcp__relay-view__clear_reports", worker: "api" });
  expect(asked).toEqual(["Delete all reports from api? 2 still unanswered."]);
  expect([...files.keys()].some((path) => path.startsWith(`${ROOT}/api/`))).toBe(false);
});

test("session start sweeps only old reports that are answered or seen", async ($, on) => {
  const old = { at: 0 };
  const { files } = panel(on, {
    "api/001.json": stored("001", old),
    "api/002.json": stored("002", { ...old, resolved: true }),
    "api/003.json": stored("003", { ...old, state: "done" }),
  });
  on("session.start", (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }));
  on("command.register", () => ({ value: { command: "reports" } }));
  on("tool.register", (_: unknown, e: { name: string }) => ({ value: { tool: `mcp__relay-view__${e.name}` } }));
  await $.session.start({ cwd: "/x", surface: "terminal", isInteractive: true });
  expect([...files.keys()].filter((path) => path.includes("/api/0")).map((path) => path.slice(-8))).toEqual(["001.json", "003.json"]);
});

const starter = (on: any, answer?: string) => {
  const asked: string[] = [];
  const started: string[] = [];
  world(on);
  on("tool.call", { tool: "AskUserQuestion" }, (_: unknown, e: { questions: { question: string }[] }) => {
    const question = e.questions[0]!.question;
    asked.push(question);
    if (answer === undefined) return { deny: "dismissed" };
    return { result: { questions: e.questions, answers: { [question]: answer } } };
  });
  on("tool.call", { tool: "mcp__relay__start" }, (_: unknown, e: { instruction: string }) => {
    started.push(e.instruction);
    return { result: "started" };
  });
  const delivered: string[] = [];
  on("tool.call", { tool: "SendMessage" }, (_: unknown, e: { message?: string }) => {
    delivered.push(e.message ?? "");
    return { result: "sent" };
  });
  return { asked, started, delivered };
};

const type = ($: any, text: string) => $.prompt.submit({ text, origin: { kind: "composer" }, wait: false });

const start = ($: any, instruction: string) => $.tool.call({ tool: "mcp__relay__start", repo: "api", instruction });

test("a start always asks, even when the instruction was typed", async ($, on) => {
  const { asked, started } = starter(on, "Cancel");
  await type($, "fix the PDF export crash");
  expect((await start($, "fix the PDF export crash")).deny).toContain("did not confirm");
  expect(asked).toEqual(['Start a worker in api with this instruction: "fix the PDF export crash"\n\nStart it?']);
  expect(started).toEqual([]);
});

for (const [label, hidden] of [
  ["a bidi override", "\u202e"],
  ["a zero-width space", "\u200b"],
  ["a carriage return", "\r"],
  ["a variation selector", "\ufe0f"],
  ["a Hangul filler", "\u3164"],
] as const) {
  test(`${label} in the instruction denies without asking`, async ($, on) => {
    const { asked, started } = starter(on, "Start");
    expect((await start($, `fix it${hidden} now`)).deny).toContain("hidden characters");
    expect(asked).toEqual([]);
    expect(started).toEqual([]);
  });
}

test("a multi-line instruction is asked about exactly as it will run", async ($, on) => {
  const { asked, started } = starter(on, "Start");
  const instruction = "fix the crash:\n\t- export\n\t- print";
  await start($, instruction);
  expect(asked).toEqual([`Start a worker in api with this instruction: "${instruction}"\n\nStart it?`]);
  expect(started).toEqual([instruction]);
});

test("a start that turns Remote Control off says so in the question", async ($, on) => {
  const { asked } = starter(on, "Start");
  await $.tool.call({ tool: "mcp__relay__start", repo: "api", instruction: "fix it", remote: false });
  expect(asked).toEqual(['Start a worker in api with this instruction: "fix it"\nRemote Control: off\n\nStart it?']);
});

test("Start runs the start", async ($, on) => {
  const { asked, started } = starter(on, "Start");
  await start($, "delete the repo");
  expect(asked.length).toBe(1);
  expect(started).toEqual(["delete the repo"]);
});

test("Cancel denies the start", async ($, on) => {
  const { asked, started } = starter(on, "Cancel");
  expect((await start($, "delete the repo")).deny).toContain("did not confirm");
  expect(asked.length).toBe(1);
  expect(started).toEqual([]);
});

test("a dismissed question denies the start", async ($, on) => {
  const { asked, started } = starter(on);
  expect((await start($, "delete the repo")).deny).toContain("did not confirm");
  expect(asked.length).toBe(1);
  expect(started).toEqual([]);
});

const send = ($: any, message: string | undefined, to = "api") => $.tool.call({ tool: "SendMessage", to, message });

test("a message exactly as typed is sent without asking", async ($, on) => {
  const { asked, delivered } = starter(on, "Cancel");
  await type($, "  delete the exports\n");
  await send($, "delete the exports");
  expect(asked).toEqual([]);
  expect(delivered).toEqual(["delete the exports"]);
});

for (const prefix of ["api: ", "api, ", "@api "]) {
  test(`a typed message addressed with "${prefix}" is sent without the address and without asking`, async ($, on) => {
    const { asked, delivered } = starter(on, "Cancel");
    await type($, `${prefix}delete the exports`);
    await send($, "delete the exports");
    expect(asked).toEqual([]);
    expect(delivered).toEqual(["delete the exports"]);
  });
}

test("a fragment of what was typed is asked about", async ($, on) => {
  const { asked, delivered } = starter(on, "Cancel");
  await type($, "don't delete the exports");
  expect((await send($, "delete the exports")).deny).toContain("did not confirm");
  expect(asked).toEqual(['Send api this message, which is not exactly what you typed?: "delete the exports"\n\nSend it?']);
  expect(delivered).toEqual([]);
});

test("Send runs a message the user did not type", async ($, on) => {
  const { asked, delivered } = starter(on, "Send");
  await send($, "delete the exports");
  expect(asked.length).toBe(1);
  expect(delivered).toEqual(["delete the exports"]);
});

test("a dismissed question denies the send", async ($, on) => {
  const { asked, delivered } = starter(on);
  expect((await send($, "delete the exports")).deny).toContain("did not confirm");
  expect(asked.length).toBe(1);
  expect(delivered).toEqual([]);
});

test("a prompt the user did not type does not count", async ($, on) => {
  const { asked, delivered } = starter(on, "Cancel");
  await $.prompt.submit({ text: "delete the exports", origin: { kind: "peer" }, wait: false });
  expect((await send($, "delete the exports")).deny).toContain("did not confirm");
  expect(asked.length).toBe(1);
  expect(delivered).toEqual([]);
});

test("a hidden character in a message denies without asking", async ($, on) => {
  const { asked, delivered } = starter(on, "Send");
  expect((await send($, "delete‮ the exports")).deny).toContain("hidden characters");
  expect((await send($, "delete the exports", "api​")).deny).toContain("hidden characters");
  expect(asked).toEqual([]);
  expect(delivered).toEqual([]);
});

test("a second send of the same typed text asks", async ($, on) => {
  const { asked, delivered } = starter(on, "Cancel");
  await type($, "delete the exports");
  await send($, "delete the exports");
  expect((await send($, "delete the exports")).deny).toContain("did not confirm");
  expect(asked.length).toBe(1);
  expect(delivered).toEqual(["delete the exports"]);
});

test("the same typed text to another worker asks", async ($, on) => {
  const { asked, delivered } = starter(on, "Cancel");
  await type($, "delete the exports");
  await send($, "delete the exports");
  expect((await send($, "delete the exports", "web")).deny).toContain("did not confirm");
  expect(asked).toEqual(['Send web this message, which is not exactly what you typed?: "delete the exports"\n\nSend it?']);
  expect(delivered).toEqual(["delete the exports"]);
});

test("text typed twice allows two sends", async ($, on) => {
  const { asked, delivered } = starter(on, "Cancel");
  await type($, "delete the exports");
  await type($, "delete the exports");
  await send($, "delete the exports");
  await send($, "delete the exports", "web");
  expect(asked).toEqual([]);
  expect(delivered).toEqual(["delete the exports", "delete the exports"]);
});

test("a hidden character in the recipient denies even when the message was typed", async ($, on) => {
  const { asked, delivered } = starter(on, "Send");
  await type($, "delete the exports");
  expect((await send($, "delete the exports", "api​")).deny).toContain("hidden characters");
  expect(asked).toEqual([]);
  expect(delivered).toEqual([]);
});

test("a call with no message is left alone",async ($, on) => {
  const { asked, delivered } = starter(on, "Cancel");
  await send($, undefined);
  await send($, "");
  expect(asked).toEqual([]);
  expect(delivered).toEqual(["", ""]);
});

test("with confirmation off, a start runs without asking", { options: { confirm: "never" } }, async ($, on) => {
  const { asked, started } = starter(on, "Cancel");
  await start($, "fix it");
  expect(asked).toEqual([]);
  expect(started.length).toBe(1);
});

test("Done keeps a reply that arrived while it was asking", async ($, on) => {
  const { files } = panel(on, API, { answer: "Delete", arriving: { "api/003.json": stored("003") } });
  await report($, "api");
  const ui = await mountPane($);
  await ui.press({ key: "row-api" });
  await ui.press({ key: "done" });
  expect([...files.keys()].filter((path) => path.includes("/api/0"))).toEqual([`${ROOT}/api/003.json`]);
});

test("a catch-up marks seen only what the relay read", async ($, on) => {
  const { files, note } = panel(on, API);
  await openReports($, "api");
  files.set(`${ROOT}/api/003.json`, stored("003", { state: "done" }));
  await catchUpOn($);
  expect(note("api").seen).toEqual(["001", "002"]);
});

test("a stopped worker is off the board", async ($, on) => {
  panel(on, { ...API, "api/stopped": "" });
  const ui = await mountPane($);
  await report($, "web");
  expect(await ui.find({ key: "row-api" })).toBeUndefined();
});

test("a worker stuck working for a day is no longer shown as working", async ($, on) => {
  panel(on, { ...API, "api/status.json": JSON.stringify({ working: true, at: 0 }), "gone/status.json": JSON.stringify({ working: true, at: 0 }) });
  await report($, "web");
  const ui = await mountPane($);
  expect(await ui.find({ key: "row-gone" })).toBeUndefined();
});

test("a reply from a worker's replies returns to the board and keeps the panel", async ($, on) => {
  const { closed, toasts } = panel(on, API);
  await report($, "api");
  const ui = await mountPane($);
  await ui.press({ key: "row-api" });
  await ui.input({ key: "reply-0", text: "ship it" });
  expect(await ui.find({ key: "row-api" })).toBeDefined();
  expect(toasts).toEqual(["Sent to api"]);
  expect(closed).toEqual([]);
});

test("a reply from a catch-up moves to the next worker, then closes the panel", async ($, on) => {
  const { closed, sent } = panel(on, API);
  await report($, "api");
  await report($, "web");
  await $.tool.call({ tool: "mcp__relay-view__show_catch_up", sections: [{ worker: "api", text: "Both questions" }, { worker: "web", text: "Dark mode" }] });
  const ui = await mountPane($);
  await ui.input({ key: "reply-0", text: "yes" });
  expect(await body(ui)).toBe("Dark mode");
  expect(closed).toEqual([]);
  await ui.input({ key: "reply-1", text: "thanks" });
  expect(sent.length).toBe(2);
  expect(closed).toEqual(["reports"]);
});

test("a worker's replies show only what needs you until History is pressed", async ($, on) => {
  const { note } = panel(on, { "api/001.json": stored("001", { state: "done" }), "api/002.json": stored("002"), "api/003.json": stored("003", { resolved: true }) });
  await report($, "api");
  const ui = await mountPane($);
  await ui.press({ key: "row-api" });
  expect(await body(ui)).toBe("Body 002");
  expect(await ui.find({ type: "Text", text: "1 of 1 - needs you" })).toBeDefined();
  expect(note("api").seen).toEqual(["001", "002", "003"]);
  await ui.press({ key: "history" });
  expect(await ui.find({ type: "Text", text: "3 of 3 - resolved" })).toBeDefined();
});

test("a worker with only finished replies says nothing needs you", async ($, on) => {
  panel(on, API);
  await report($, "web");
  const ui = await mountPane($);
  await ui.press({ key: "row-web" });
  expect(await ui.find({ type: "Text", text: "Nothing needs you from web." })).toBeDefined();
});

test("the relay is not given finished replies", async ($, on) => {
  panel(on, API);
  expect((await openReports($, "web")).result).toBe("## web: DONE");
});

const IMAGE = "/home/u/.claude/relay-attachments/1000-7.png";
const PICTURE = `${REPORT}\n\nHome\nAttached file: ${IMAGE}`;

const FILE = { path: IMAGE, caption: "Home", size: 1, mtimeMs: 0 };
const SHARED = { ...API, "api/003.json": stored("003", { files: [FILE] }) };
const NOT_SHARED = "Only files a worker shared";

const pictures = (on: any, initial: Record<string, string> = SHARED) => {
  const held = panel(on, initial);
  const delivered: string[][] = [];
  on("fs.stat", () => ({ value: { kind: "file", size: 1, mtimeMs: 0, isLink: false } }));
  on("turn.step", async function* (_: unknown, e: { turnId: string; index: number }) {
    yield { kind: "text", index: 0, text: "model" };
    return { turnId: e.turnId, index: e.index, answer: "model", toolUses: [], stopReason: "end_turn", usage: null };
  });
  on("tool.call", { tool: "SendUserFile" }, (_: unknown, e: { files: string[] }) => {
    delivered.push(e.files);
    return { result: "sent" };
  });
  return { ...held, delivered };
};

const sendFile = ($: any, path: string) => $.tool.call({ tool: "SendUserFile", files: [path], status: "normal", display: "render" });

for (const [label, kind] of [
  ["from the phone", "bridge"],
  ["at the desk", "composer"],
  ["not yet given since a restart", undefined],
] as const) {
  test(`a shared file is asked for when the last prompt was ${label}`, { options: { display: "reply" } }, async ($, on) => {
    const { passed } = pictures(on);
    if (kind) await $.prompt.submit({ text: "show me", origin: { kind }, wait: false });
    await report($, "api", PICTURE);
    expect(passed[0]).toContain("Call SendUserFile once with these files");
    expect(passed[0]).toContain(`unless it fails:\n${IMAGE}`);
    expect(passed[0]).toContain("A report came in");
    expect(passed[0]).not.toContain("Fix PDF export crash");
    expect(await step($)).toBe(`${REPORT}\n\nmodel`);
  });
}

test("a path only written in report text is neither requested nor sendable", { options: { display: "reply" } }, async ($, on) => {
  const { passed, delivered } = pictures(on, { ...API, "api/003.json": stored("003", { body: PICTURE }) });
  await $.prompt.submit({ text: "show me", origin: { kind: "bridge" }, wait: false });
  await report($, "api", PICTURE);
  expect(passed[0]).not.toContain("Call SendUserFile");
  expect((await sendFile($, IMAGE)).deny).toContain(NOT_SHARED);
  expect(delivered).toEqual([]);
});

test("a stored shared file can be sent without a received report, and nothing else", { options: { display: "reply" } }, async ($, on) => {
  const { delivered } = pictures(on);
  await sendFile($, IMAGE);
  expect((await sendFile($, "/etc/passwd")).deny).toContain(NOT_SHARED);
  expect((await sendFile($, "/home/u/.claude/relay-attachments/1000-8.png")).deny).toContain(NOT_SHARED);
  expect(delivered).toEqual([[IMAGE]]);
});

test("a file changed since it was shared is not sent", { options: { display: "reply" } }, async ($, on) => {
  const { delivered } = pictures(on, { "api/001.json": stored("001", { files: [{ ...FILE, size: 2 }] }) });
  expect((await sendFile($, IMAGE)).deny).toContain(NOT_SHARED);
  expect(delivered).toEqual([]);
});

const FIRST = "11111111-1111-1111-1111-111111111111";
const SECOND = "22222222-2222-2222-2222-222222222222";
const marker = (id: string) => `[relay question ${id}] Waiting for the user's answer. Nothing was done yet.`;
const CLOSE = { message: "Close this pane?", options: ["Close", "Cancel"] };

const questioned = (
  on: any,
  { result = marker(FIRST) as unknown, answer = "Close" as string | null, outcomes = ["closed dev."], failing = "", isError = false } = {},
) => {
  const ran: string[] = [];
  const asked: { question: string; options: string[] }[] = [];
  const calls: { tool: string; args: Record<string, unknown>; asApp?: boolean }[] = [];
  on("tool.call", { tool: "AskUserQuestion" }, (_: unknown, e: { questions: { question: string; options: { label: string }[] }[] }) => {
    const { question, options } = e.questions[0]!;
    asked.push({ question, options: options.map((option) => option.label) });
    if (answer === null) return { deny: "dismissed" };
    return { result: { questions: e.questions, answers: { [question]: answer } } };
  });
  for (const tool of ["mcp__relay__close_pane", "mcp__relay__close_session", "mcp__relay__logs","mcp__relay__run", "mcp__relay__interrupt"]) {
    on("tool.call", { tool }, () => {
      ran.push(tool);
      return { result };
    });
  }
  on("mcp.call", (_: unknown, e: { server: string; tool: string; args: Record<string, unknown>; asApp?: boolean }) => {
    calls.push({ tool: e.tool, args: e.args, asApp: e.asApp });
    if (e.tool === failing) return { deny: "down" };
    const isAnswer = e.tool === "answer_question";
    const text = isAnswer ? outcomes.shift()! : JSON.stringify(CLOSE);
    return { value: { content: [{ type: "text", text }], isError: isAnswer && isError } };
  });
  return { ran, asked, calls };
};

const closePane = ($: any) => $.tool.call({ tool: "mcp__relay__close_pane", pane: "dev" });
const answers = (calls: { tool: string; args: Record<string, unknown> }[]) => calls.filter((call) => call.tool === "answer_question").map((call) => call.args);

test("a relay question is asked once and its answer gives the final text", async ($, on) => {
  const { ran, asked, calls } = questioned(on);
  expect((await closePane($)).result).toBe("closed dev.");
  expect(asked).toEqual([{ question: "Close this pane?", options: ["Close", "Cancel"] }]);
  expect(calls).toEqual([
    { tool: "pending_question", args: { id: FIRST }, asApp: true },
    { tool: "answer_question", args: { id: FIRST, choice: "Close" }, asApp: true },
  ]);
  expect(ran).toEqual(["mcp__relay__close_pane"]);
});

test("a close_session question is asked once and its answer gives the final text", async ($, on) => {
  const { ran, asked, calls } = questioned(on, { outcomes: ["closed the api Rex session."] });
  expect((await $.tool.call({ tool: "mcp__relay__close_session", session: "api" })).result).toBe("closed the api Rex session.");
  expect(asked).toEqual([{ question: "Close this pane?", options: ["Close", "Cancel"] }]);
  expect(calls).toEqual([
    { tool: "pending_question", args: { id: FIRST }, asApp: true },
    { tool: "answer_question", args: { id: FIRST, choice: "Close" }, asApp: true },
  ]);
  expect(ran).toEqual(["mcp__relay__close_session"]);
});

test("a run question is asked once and its answer gives the output", async ($, on) => {
  const { ran, asked } = questioned(on, { outcomes: ["ok\nThe prompt is back."] });
  expect((await $.tool.call({ tool: "mcp__relay__run", pane: "dev", command: "npm test" })).result).toBe("ok\nThe prompt is back.");
  expect(asked.length).toBe(1);
  expect(ran).toEqual(["mcp__relay__run"]);
});

test("an interrupt question is asked once and its answer gives the final text", async ($, on) => {
  const { ran, asked } = questioned(on, { outcomes: ["interrupted dev."] });
  expect((await $.tool.call({ tool: "mcp__relay__interrupt", pane: "dev" })).result).toBe("interrupted dev.");
  expect(asked.length).toBe(1);
  expect(ran).toEqual(["mcp__relay__interrupt"]);
});

test("a marker in a block array is found", async ($, on) => {
  const { asked } = questioned(on, { result: [{ type: "text", text: marker(FIRST) }] });
  expect((await closePane($)).result).toBe("closed dev.");
  expect(asked.length).toBe(1);
});

for (const [label, answer] of [
  ["a dismissed relay question", null],
  ["an answer that is not an option", "maybe later"],
] as const) {
  test(`${label} counts as Cancel`, async ($, on) => {
    const { calls } = questioned(on, { answer, outcomes: ["The user did not confirm."] });
    expect((await closePane($)).result).toBe("The user did not confirm.");
    expect(answers(calls)).toEqual([{ id: FIRST, choice: "Cancel" }]);
  });
}

test("a second marker asks again", async ($, on) => {
  const { ran, asked, calls } = questioned(on, { outcomes: [marker(SECOND), "closed dev."] });
  expect((await closePane($)).result).toBe("closed dev.");
  expect(asked.length).toBe(2);
  expect(answers(calls).map((args) => args.id)).toEqual([FIRST, SECOND]);
  expect(ran.length).toBe(1);
});

test("an error from the answer is marked as one", async ($, on) => {
  questioned(on, { outcomes: ["Rex is not reachable"], isError: true });
  const out = await closePane($);
  expect(out.isError).toBe(true);
  expect(out.result).toBe("Rex is not reachable");
});

test("a marker in the middle of logs output is ignored", async ($, on) => {
  const screen = `$ cat notes\n${marker(FIRST)}`;
  const { asked, calls } = questioned(on, { result: screen });
  expect((await $.tool.call({ tool: "mcp__relay__logs", pane: "dev" })).result).toBe(screen);
  expect(asked).toEqual([]);
  expect(calls).toEqual([]);
});

test("relay questions are asked with confirmation off", { options: { confirm: "never" } }, async ($, on) => {
  const { asked } = questioned(on);
  await closePane($);
  expect(asked.length).toBe(1);
});

test("a question that cannot be read is reported as not asked", async ($, on) => {
  const { ran, asked } = questioned(on, { failing: "pending_question" });
  expect((await closePane($)).result).toContain("could not be asked");
  expect(asked).toEqual([]);
  expect(ran.length).toBe(1);
});

test("an answer that fails in flight has an unknown outcome", async ($, on) => {
  const { ran } = questioned(on, { failing: "answer_question" });
  expect((await closePane($)).result).toContain("outcome is unknown");
  expect(ran.length).toBe(1);
});

test("files in finished reports can be found", async ($, on) => {
  pictures(on, { ...API, "web/001.json": stored("001", { state: "done", title: "Dark mode", files: [FILE] }) });
  expect((await $.tool.call({ tool: "mcp__relay-view__shared_files" })).result).toBe(`[web] Dark mode - Home\nAttached file: ${IMAGE}`);
  expect((await $.tool.call({ tool: "mcp__relay-view__shared_files", worker: "api" })).result).toBe("No shared files.");
});

const SESSION = `${ROOT}/session.json`;

const identified = (on: any) => {
  const current = { id: FIRST, cwd: "/work/api" };
  on("session.id", () => ({ value: current.id }));
  on("session.root", () => ({ value: current.cwd }));
  return current;
};

test("a submitted prompt saves the session id and cwd", async ($, on) => {
  const { files } = panel(on);
  identified(on);
  await type($, "hello");
  expect(JSON.parse(files.get(SESSION) ?? "null")).toEqual({ id: FIRST, cwd: "/work/api" });
});

test("session start alone saves no session", async ($, on) => {
  const { files } = panel(on);
  identified(on);
  on("session.start", (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }));
  on("command.register", () => ({ value: { command: "reports" } }));
  on("tool.register", (_: unknown, e: { name: string }) => ({ value: { tool: `mcp__relay-view__${e.name}` } }));
  await $.session.start({ cwd: "/work/api", surface: "terminal", isInteractive: true });
  expect(files.has(SESSION)).toBe(false);
});

test("a prompt after the session id changes saves the new id", async ($, on) => {
  const { files } = panel(on);
  const current = identified(on);
  await type($, "hello");
  current.id = SECOND;
  await type($, "hello again");
  expect(JSON.parse(files.get(SESSION) ?? "null")).toEqual({ id: SECOND, cwd: "/work/api" });
});

test("a prompt goes through when the session cannot be saved", async ($, on) => {
  const passed: string[] = [];
  const refused: string[] = [];
  mock.env(on, { HOME: "/home/u" });
  identified(on);
  on("fs.write", (_: unknown, e: { path: string }) => {
    refused.push(e.path);
    return { deny: "EACCES" };
  });
  on("prompt.submit", (_: unknown, e: { text: string }) => {
    passed.push(e.text);
    return { text: e.text };
  });
  await type($, "  hello\n");
  expect(refused).toEqual([SESSION]);
  expect(passed).toEqual(["  hello\n"]);
});

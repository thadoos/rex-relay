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
  await receive($, REPORT);
  await $.turn.start({ text: wrapped(REPORT), turnId: "t" });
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
  expect(received.text?.endsWith("\n</cross-session-message>")).toBe(true);
  await $.turn.start({ text: received.text, turnId: "t" });
  expect(await step($)).toBe("model");
  expect(calls.length).toBe(1);
});

const panel = (on: any, { isPlaced = true, isDelivered = true } = {}) => {
  const passed: string[] = [];
  const sent: { to: string; text: string }[] = [];
  const status: (string | undefined)[] = [];
  const closed: string[] = [];
  mock.store(on);
  on("session.receive", (_: unknown, e: { text: string }) => {
    passed.push(e.text);
    return { text: e.text };
  });
  on("session.send", (_: unknown, e: { to: string; text: string }) => {
    sent.push({ to: e.to, text: e.text });
    return isDelivered ? { isDelivered } : { isDelivered, reason: "nobody by that name" };
  });
  on("ui.open", () => ({ value: isPlaced ? { isPlaced } : { isPlaced, reason: "narrow" } }));
  on("ui.close", (_: unknown, e: { id: string }) => {
    closed.push(e.id);
    return { value: undefined };
  });
  on("ui.status", (_: unknown, e: { text: string | undefined }) => {
    status.push(e.text);
    return { value: undefined };
  });
  return { passed, sent, status, closed };
};

const report = ($: any, name: string, body: string, from: string | null = "uds:/tmp/w.sock") =>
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

const SECOND = "# [web] Add dark mode\n\nAll set.";

test("a report is consumed and shown in the panel under its header", async ($, on) => {
  const { passed } = panel(on);
  expect((await report($, "api", REPORT)).consumed).toBe("shown in the reports panel");
  expect(passed).toEqual([]);
  for (const surface of ["terminal", "desktop"] as const) {
    const ui = await mountPane($, surface);
    expect((await ui.find({ type: "Text" }))?.text).toBe("[api] Fix PDF export crash");
    expect((await ui.find({ type: "Markdown" }))?.props.text).toBe("\nDone. `a <b> & \"c\"`");
    await ui.unmount();
  }
});

test("Enter sends the reply to the sender word for word and shows the next report", async ($, on) => {
  const { sent } = panel(on);
  await report($, "api-2", REPORT, "uds:/tmp/api-2.sock");
  await report($, "web", SECOND);
  const ui = await mountPane($);
  await ui.input({ key: "reply-0", text: "  ship it\nnow " });
  expect(sent).toEqual([{ to: "uds:/tmp/api-2.sock", text: "  ship it\nnow " }]);
  expect((await ui.find({ type: "Text" }))?.text).toBe("[web] Add dark mode");
});

test("a reply to a report with no sender address fails and sends nothing", async ($, on) => {
  const { sent } = panel(on);
  expect((await report($, "api", REPORT, null)).consumed).toBe("shown in the reports panel");
  const ui = await mountPane($);
  await ui.input({ key: "reply-0", text: "ship it" });
  expect(sent).toEqual([]);
  expect((await ui.find({ type: "Text" }))?.text).toBe("[api] Fix PDF export crash");
  expect(await ui.find({ type: "Text", text: /Not sent to api: the report has no sender address/ })).toBeDefined();
});

test("Continue with an empty reply sends nothing and closes the panel after the last report", async ($, on) => {
  const { sent, closed } = panel(on);
  await report($, "api", REPORT);
  await report($, "web", SECOND);
  const ui = await mountPane($);
  await ui.press({ key: "continue" });
  expect((await ui.find({ type: "Text" }))?.text).toBe("[web] Add dark mode");
  expect(closed).toEqual([]);
  await ui.press({ key: "continue" });
  expect(sent).toEqual([]);
  expect(closed).toEqual(["reports"]);
});

test("a failed delivery keeps the report and shows why", async ($, on) => {
  panel(on, { isDelivered: false });
  await report($, "api", REPORT);
  const ui = await mountPane($);
  await ui.input({ key: "reply-0", text: "ship it" });
  expect((await ui.find({ type: "Text" }))?.text).toBe("[api] Fix PDF export crash");
  expect(await ui.find({ type: "Text", text: /Not sent to api: nobody by that name/ })).toBeDefined();
});

test("a panel that cannot be placed leaves a waiting status", async ($, on) => {
  const { status } = panel(on, { isPlaced: false });
  await report($, "api", REPORT);
  expect(status.at(-1)).toBe("1 report waiting - /reports");
  await report($, "web", SECOND);
  expect(status.at(-1)).toBe("2 reports waiting - /reports");
});

test("the panel leaves messages from other sessions to the model", async ($, on) => {
  const { passed } = panel(on);
  expect((await receive($, "hello", "something-else")).consumed).toBeUndefined();
  expect(passed.length).toBe(1);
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

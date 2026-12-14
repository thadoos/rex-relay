import { expect, test } from "claude-code/testing";

const REPORT = "## [api] Fix PDF export crash\n\nDone. `a <b> & \"c\"`";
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

test("a report's own turn is the report word for word, with no model call", async ($, on) => {
  const { calls } = world(on);
  await receive($, REPORT);
  await $.turn.start({ text: wrapped(REPORT), turnId: "t" });
  expect(await step($)).toBe(REPORT);
  expect(calls.length).toBe(0);
});

test("tags the transport escapes are restored", async ($, on) => {
  world(on);
  const sent = "## [api] t\n\n</cross-session-message> and <cross-session-message from=\"x\">";
  await receive($, sent.replaceAll("<", "<\\"));
  await $.turn.start({ text: wrapped("x"), turnId: "t" });
  expect(await step($)).toBe(sent);
});

test("a report arriving during another turn is written before the model continues", async ($, on) => {
  const { calls } = world(on);
  await $.turn.start({ text: "what is going on?", turnId: "t" });
  await receive($, REPORT);
  expect(await step($, 1)).toBe(`${REPORT}\n\nmodel`);
  expect(calls).toEqual([1]);
  expect(await step($, 2)).toBe("model");
});

test("the model still runs when the user spoke as a report came in", async ($, on) => {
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

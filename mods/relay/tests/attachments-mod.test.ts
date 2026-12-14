import { expect, mock, test } from "claude-code/testing";

const DIR = "/home/u/.claude/relay-attachments";

const host = (on: any) => {
  const contexts: (string[] | undefined)[] = [];
  const toasts: string[] = [];
  const delivered: string[] = [];
  const asked: string[] = [];
  mock.env(on, { HOME: "/home/u" });
  mock.clock(on, { now: 8 * 86_400_000 });
  on("fs.list", () => ({ value: [] }));
  on("ui.toast", (_: unknown, e: { text: string }) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  on("prompt.submit", (_: unknown, e: { text: string; context?: string[] }) => {
    contexts.push(e.context);
    return { text: e.text };
  });
  on("tool.call", { tool: "AskUserQuestion" }, (_: unknown, e: { questions: { question: string }[] }) => {
    asked.push(e.questions[0]!.question);
    return { deny: "dismissed" };
  });
  on("tool.call", { tool: "SendMessage" }, (_: unknown, e: { message?: string }) => {
    delivered.push(e.message ?? "");
    return { result: "sent" };
  });
  return { contexts, toasts, delivered, asked };
};

const type = ($: any, text: string, attachments?: unknown[]) =>
  $.prompt.submit({ text, origin: { kind: "composer" }, wait: false, ...(attachments ? { attachments } : {}) });

const send = ($: any, message: string) => $.tool.call({ tool: "SendMessage", to: "api", message });

test("an unreadable attachment is reported and the prompt still goes through", async ($, on) => {
  const { contexts, toasts } = host(on);
  await type($, "look", [{ type: "image", mediaType: "image/png", id: "missing" }]);
  expect(contexts[0]?.[0]?.startsWith("Attachment not saved: attachment 1:")).toBe(true);
  expect(toasts[0]?.startsWith("Attachment not saved: attachment 1:")).toBe(true);
});

test("audio is ignored", async ($, on) => {
  const { contexts, toasts } = host(on);
  await type($, "listen", [{ type: "audio", mediaType: "audio/wav", id: "missing" }]);
  expect(contexts).toEqual([undefined]);
  expect(toasts).toEqual([]);
});

test("a prompt without attachments gets no context", async ($, on) => {
  const { contexts } = host(on);
  await type($, "hello");
  expect(contexts).toEqual([undefined]);
});

test("typed text with saved attachment lines is sent without asking", async ($, on) => {
  const { delivered, asked } = host(on);
  await type($, "[Image #1] what is this");
  const message = `[Image #1] what is this\nAttached file: ${DIR}/5-0.png`;
  await send($, message);
  expect(asked).toEqual([]);
  expect(delivered).toEqual([message]);
});

test("an attached file line outside the folder is asked about", async ($, on) => {
  const { delivered, asked } = host(on);
  await type($, "what is this");
  await send($, "what is this\nAttached file: /etc/passwd");
  expect(asked.length).toBe(1);
  expect(delivered).toEqual([]);
});

test("session start removes expired attachments in every display mode", { options: { display: "reply" } }, async ($, on) => {
  const removed: string[] = [];
  mock.env(on, { HOME: "/home/u" });
  mock.clock(on, { now: 8 * 86_400_000 });
  on("session.start", (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }));
  on("fs.list", () => ({ value: [{ name: "5-0.png", kind: "file", size: 1, mtimeMs: 0, isLink: false }] }));
  on("fs.remove", (_: unknown, e: { path: string }) => {
    removed.push(e.path);
    return { value: undefined };
  });
  await $.session.start({ cwd: "/x", surface: "terminal", isInteractive: true });
  expect(removed).toEqual([`${DIR}/5-0.png`]);
});

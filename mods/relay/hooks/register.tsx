import { atom, read, update } from "claude-code";
import type { EngineInterface, Register } from "claude-code";

const TYPED = new Set(["composer", "bridge", "sdk"]);
const WRAPPER = /^<cross-session-message\b[^>]*>\n([\s\S]*)\n<\/cross-session-message>$/;
const HEADER = /^# (\[[^\]\n]+\][^\n]*)(?:\n|$)/;
const ESCAPED_TAG = /<\\(?=\/?\s*(?:cross-session-message|teammate-message)\b)/gi;
const UNDRAWABLE = /[^\P{Cc}\t\n]/gu;

const ENVELOPE_END = /\n<\/cross-session-message>$/;
const RETYPE_REQUEST = "[relay view] The user cannot see this report. Repeat it to them word for word, header included.";

const SENDER = /^<cross-session-message\b[^>]*\bfrom-name="([^"]*)"/;
const HEADER_NAME = /^\[([^\]]+)\]/;
const PANE = "reports";
const NOT_CONFIRMED = "The user did not confirm this start. Do not retry; tell them what you wanted to start.";

const queue = atom({ plugin: "relay-view", key: "queue" } as const, [] as string[], { shape: "queue-1" });
const answered = atom({ plugin: "relay-view", key: "answered" } as const, 0, { shape: "answered-1" });
const failure = atom({ plugin: "relay-view", key: "failure" } as const, "", { shape: "failure-1" });

const unescapeTags = (text: string) => text.replace(ESCAPED_TAG, "<");

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();

const save = async ($: EngineInterface, change: (list: string[]) => string[]) => {
  const list = await update($, queue, change);
  await $.store.set("queue", list);
  return list;
};

const show = async ($: EngineInterface, list: string[], focus = false) => {
  if (list.length === 0) {
    $.ui.status(undefined);
    await $.ui.close({ id: PANE });
    return;
  }
  const opened = await $.ui.open({ id: PANE, title: "Reports", ...(focus ? { focus: true as const } : {}) });
  $.ui.status(opened.isPlaced ? undefined : `${list.length} ${list.length === 1 ? "report" : "reports"} waiting - /reports`);
};

const advance = async ($: EngineInterface, reply: { draft: string; isSending: boolean }, message: string) => {
  if (reply.isSending) return;
  reply.isSending = true;
  try {
    const head = (await read($, queue))[0];
    if (head === undefined) return;
    const { to, text } = JSON.parse(head) as { to: string; text: string };
    if (message.trim() !== "") {
      let reason: string | undefined;
      try {
        const sent = await $.session.send({ to, text: message });
        if (!sent.isDelivered) reason = sent.reason;
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      if (reason !== undefined) {
        reply.draft = message;
        await update($, failure, () => `Not sent to ${to}: ${reason}`);
        return;
      }
    }
    const list = await save($, (held) => (held[0] === head ? held.slice(1) : held));
    reply.draft = "";
    await update($, failure, () => "");
    await update($, answered, (count) => count + 1);
    await show($, list);
    await $.ui.scroll({ to: "start", in: PANE }).catch(() => undefined);
  } finally {
    reply.isSending = false;
  }
};

export const register: Register = (on, options) => {
  const display = options.display ?? "panel";
  const asReply = display === "reply";
  const pending: string[] = [];
  const typed: string[] = [];
  let isReportTurn = false;
  let isUserWaiting = false;
  const reply = { draft: "", isSending: false };

  on("session.receive", async ($, e, next) => {
    const isReport = e.agentId === undefined && e.origin.kind === "peer" && e.origin.plugin === "relay-worker";
    if (isReport && display === "panel") {
      const text = unescapeTags(WRAPPER.exec(e.text)?.[1] ?? e.text);
      const to = SENDER.exec(e.text)?.[1] || HEADER_NAME.exec(HEADER.exec(text)?.[1] ?? "")?.[1];
      if (to) {
        await show($, await save($, (held) => [...held, JSON.stringify({ to, text })]));
        return { consumed: "shown in the reports panel" };
      }
    }
    if (isReport && display === "retype") return next({ ...e, text: e.text.replace(ENVELOPE_END, `\n\n${RETYPE_REQUEST}$&`) });
    const result = await next(e);
    if (isReport && asReply && result.consumed === undefined) {
      pending.push(unescapeTags(WRAPPER.exec(result.text)?.[1] ?? result.text));
    }
    return result;
  });

  on("session.start", async ($, e, next) => {
    if (display !== "panel") return next(e);
    await $.command.register({ name: "reports", description: "Show worker reports waiting for you" });
    const stored = await $.store.get("queue");
    if (Array.isArray(stored)) {
      const list = await update($, queue, () => stored as string[]);
      if (list.length > 0) await show($, list);
    }
    return next(e);
  });

  on("command.run", { command: "reports" }, async ($) => {
    const list = await read($, queue);
    if (list.length === 0) return { text: "No reports waiting." };
    await show($, list, true);
    return {};
  });

  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e) => {
    const { Box, Text, Markdown, Input, Button } = $.ui.resolve(e);
    const list = await read($, queue);
    const answeredCount = await read($, answered);
    const error = await read($, failure);
    const head = list[0];
    if (head === undefined) return <Text dimColor>No reports waiting.</Text>;
    const { to, text } = JSON.parse(head) as { to: string; text: string };
    const match = HEADER.exec(text);
    return (
      <Box flexDirection="column">
        <Text bold color="cyan">
          {match?.[1] ?? to}
        </Text>
        <Text dimColor>{`1 of ${list.length}`}</Text>
        <Box flexDirection="column" overflowY="scroll">
          <Markdown text={text.slice(match?.[0].length ?? 0).replace(UNDRAWABLE, "").slice(0, 90000)} />
        </Box>
        {error !== "" && <Text color="red">{error}</Text>}
        <Input
          key={`reply-${answeredCount}`}
          label="Reply"
          placeholder="Leave empty to continue without sending"
          submitLabel="continue"
          rows={2}
          autoFocus
          value={reply.draft}
          onInput={(v) => {
            reply.draft = v;
          }}
          onSubmit={(v) => advance($, reply, v)}
        />
        <Button key="continue" label="Continue" onPress={() => advance($, reply, reply.draft)} />
      </Box>
    );
  });

  on("prompt.submit", ($, e, next) => {
    if (TYPED.has(e.origin.kind)) {
      isUserWaiting = true;
      typed.push(collapse(e.text));
      if (typed.length > 5) typed.shift();
    }
    return next(e);
  });

  on("tool.call", { tool: "mcp__relay__start" }, async ($, e, next) => {
    try {
      const instruction = collapse(e.instruction);
      const isTyped = instruction !== "" && typed.some((prompt) => prompt.includes(instruction));
      if (!isTyped) {
        const answer = await $.ui.ask(
          `Start a worker in ${e.repo} with an instruction you did not type: "${e.instruction.replace(UNDRAWABLE, "")}"\n\nStart it?`,
          ["Start", "Cancel"],
        );
        if (answer !== "Start") return { deny: NOT_CONFIRMED };
      }
    } catch {
      return { deny: NOT_CONFIRMED };
    }
    return next(e);
  }).catch(($, e, next) => (next.called ? next(e) : { deny: NOT_CONFIRMED }));

  on("turn.start", ($, e, next) => {
    if (e.agentId === undefined) isReportTurn = pending.length > 0 && WRAPPER.test(e.text);
    return next(e);
  });

  on("turn.step", async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e);
    const skipsModel = isReportTurn && e.index === 0 && !isUserWaiting && pending.length > 0;
    isUserWaiting = false;
    if (pending.length === 0) return yield* next(e);
    const text = pending.splice(0).join("\n\n");
    if (!skipsModel) {
      yield { kind: "text", index: 0, text: `${text}\n\n` };
      return yield* next(e);
    }
    yield { kind: "text", index: 0, text };
    yield { kind: "stop", stopReason: "end_turn", usage: null };
    return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: "end_turn", usage: null };
  });

  on("ui.render", { component: "UserMessage" }, ($, e, next) => {
    const match = display === "row" && e.props.origin.kind === "peer" ? HEADER.exec(e.props.text) : null;
    if (!match) return next(e);
    const { Box, Text, Markdown } = $.ui.resolve(e);
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text bold color="cyan">
          {match[1]}
        </Text>
        <Markdown text={unescapeTags(e.props.text.slice(match[0].length)).replace(UNDRAWABLE, "")} />
      </Box>
    );
  });
};

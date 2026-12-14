import type { Register } from "claude-code";

const TYPED = new Set(["composer", "bridge", "sdk"]);
const WRAPPER = /^<cross-session-message\b[^>]*>\n([\s\S]*)\n<\/cross-session-message>$/;
const HEADER = /^## (\[[^\]\n]+\][^\n]*)(?:\n|$)/;
const ESCAPED_TAG = /<\\(?=\/?\s*(?:cross-session-message|teammate-message)\b)/gi;
const UNDRAWABLE = /[^\P{Cc}\t\n]/gu;

const ENVELOPE_END = /\n<\/cross-session-message>$/;
const RETYPE_REQUEST = "[relay view] The user cannot see this report. Repeat it to them word for word, header included.";

const unescapeTags = (text: string) => text.replace(ESCAPED_TAG, "<");

export const register: Register = (on, options) => {
  const display = options.display ?? "reply";
  const asReply = display === "reply";
  const pending: string[] = [];
  let isReportTurn = false;
  let isUserWaiting = false;

  on("session.receive", async ($, e, next) => {
    const isReport = e.agentId === undefined && e.origin.kind === "peer" && e.origin.plugin === "relay-worker";
    if (isReport && display === "retype") return next({ ...e, text: e.text.replace(ENVELOPE_END, `\n\n${RETYPE_REQUEST}$&`) });
    const result = await next(e);
    if (isReport && asReply && result.consumed === undefined) {
      pending.push(unescapeTags(WRAPPER.exec(result.text)?.[1] ?? result.text));
    }
    return result;
  });

  on("prompt.submit", ($, e, next) => {
    if (TYPED.has(e.origin.kind)) isUserWaiting = true;
    return next(e);
  });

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

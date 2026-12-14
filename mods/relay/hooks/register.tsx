import { atom, read, update } from "claude-code";
import type { EngineInterface, PromptSubmitAttachment, Register } from "claude-code";
import { attachmentsDir, contextFor, expired, fileNameFor, withoutAttachmentLines } from "./attachments";

const TYPED = new Set(["composer", "bridge", "sdk"]);
const WRAPPER = /^<cross-session-message\b[^>]*>\n([\s\S]*)\n<\/cross-session-message>$/;
const HEADER = /^# (\[[^\]\n]+\][^\n]*)(?:\n|$)/;
const ESCAPED_TAG = /<\\(?=\/?\s*(?:cross-session-message|teammate-message)\b)/gi;
const UNDRAWABLE = /[^\P{Cc}\t\n]/gu;

const ENVELOPE_END = /\n<\/cross-session-message>$/;
const RETYPE_REQUEST = "[relay view] The user cannot see this report. Repeat it to them word for word, header included.";

const SENDER_ADDRESS = /^<cross-session-message\b[^>]*?\sfrom="([^"]*)"/;
const SENDER_NAME = /^<cross-session-message\b[^>]*?\sfrom-name="([^"]*)"/;
const HIDDEN = /(?![\t\n])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
const HAS_HIDDEN = "Not started: the instruction has hidden characters. Remove them before starting.";
const HEADER_NAME = /^\[([^\]]+)\]/;
const PANE = "reports";
const NOT_CONFIRMED = "The user did not confirm this start. Do not retry; tell them what you wanted to start.";
const SEND_NOT_CONFIRMED = "The user did not confirm this send. Do not retry; tell them what you wanted to send.";
const SEND_HAS_HIDDEN = "Not sent: the recipient or message has hidden characters, so the user did not confirm it. Do not retry; tell them what you wanted to send.";
const TYPED_KEPT = 5;

const queue = atom({ plugin: "relay-view", key: "queue" } as const, [] as string[], { shape: "queue-1" });
const answered = atom({ plugin: "relay-view", key: "answered" } as const, 0, { shape: "answered-1" });
const failure = atom({ plugin: "relay-view", key: "failure" } as const, "", { shape: "failure-1" });

const unescapeTags = (text: string) => text.replace(ESCAPED_TAG, "<");

const parseEntry = (entry: string) => {
  const { to, name, text } = JSON.parse(entry) as { to: string; name?: string; text: string };
  return { to, name: name ?? to, text };
};

const useTyped = (typed: string[], to: string, message: string) => {
  const text = message.trim();
  const index = typed.findIndex(
    (entry) =>
      entry === text ||
      [`${to}:`, `${to},`, `@${to}`].some((address) => {
        const rest = entry.slice(address.length);
        return entry.startsWith(address) && /^\s/.test(rest) && rest.trim() === text;
      }),
  );
  if (index === -1) return false;
  typed.splice(index, 1);
  return true;
};

const confirmed = async ($: EngineInterface, question: string, yes: string) => {
  try {
    return (await $.ui.ask(question, [yes, "Cancel"])) === yes;
  } catch {
    return false;
  }
};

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
    const { to, name } = parseEntry(head);
    if (message.trim() !== "") {
      let reason: string | undefined;
      try {
        if (to === "") {
          reason = "the report has no sender address";
        } else {
          const sent = await $.session.send({ to, text: message });
          if (!sent.isDelivered) reason = sent.reason;
        }
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      if (reason !== undefined) {
        reply.draft = message;
        await update($, failure, () => `Not sent to ${name}: ${reason}`);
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

const sweep = async ($: EngineInterface) => {
  try {
    const home = await $.env.get("HOME");
    if (!home) return;
    const dir = attachmentsDir(home);
    const now = await $.clock.now();
    for (const name of expired(await $.fs.list(dir), now)) await $.fs.remove(`${dir}/${name}`);
  } catch {
    return;
  }
};

const saveAttachment = async ($: EngineInterface, id: string | undefined, index: number) => {
  const home = await $.env.get("HOME");
  if (!home) throw new Error("HOME is not set");
  if (!id) throw new Error("it has no id");
  const media = await $.prompt.media({ id });
  if (media.deny !== undefined) throw new Error(media.deny);
  if (media.unreadable !== undefined) throw new Error(media.unreadable);
  if (media.next !== undefined) throw new Error("it is larger than 4 MiB");
  const name = fileNameFor(media.mediaType, await $.clock.now(), index);
  if (!name) throw new Error(`${media.mediaType} is not a supported type`);
  const path = `${attachmentsDir(home)}/${name}`;
  await $.fs.write(path, { base64: media.base64 });
  return path;
};

const saveAttachments = async ($: EngineInterface, attachments: readonly PromptSubmitAttachment[]) => {
  const saved: string[] = [];
  const failed: string[] = [];
  for (const [index, attachment] of attachments.entries()) {
    if (attachment.type === "audio") continue;
    try {
      saved.push(await saveAttachment($, attachment.id, index));
    } catch (error) {
      failed.push(`attachment ${index + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  for (const line of contextFor([], failed)) $.ui.toast(line);
  if (saved.length > 0) await sweep($);
  return contextFor(saved, failed);
};

export const register: Register = (on, options) => {
  const display = options.display ?? "panel";
  const asReply = display === "reply";
  const isBypassed = options.confirm === "never";
  const pending: string[] = [];
  let isReportTurn = false;
  let isUserWaiting = false;
  const reply = { draft: "", isSending: false };
  const typed: string[] = [];

  on("session.receive", async ($, e, next) => {
    const isReport = e.agentId === undefined && e.origin.kind === "peer" && e.origin.plugin === "relay-worker";
    if (isReport && display === "panel") {
      const text = unescapeTags(WRAPPER.exec(e.text)?.[1] ?? e.text);
      const name = SENDER_NAME.exec(e.text)?.[1] || HEADER_NAME.exec(HEADER.exec(text)?.[1] ?? "")?.[1];
      if (name) {
        const to = SENDER_ADDRESS.exec(e.text)?.[1] ?? "";
        await show($, await save($, (held) => [...held, JSON.stringify({ to, name, text })]));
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
    await sweep($);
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
    const { name, text } = parseEntry(head);
    const match = HEADER.exec(text);
    return (
      <Box flexDirection="column">
        <Text bold color="cyan">
          {match?.[1] ?? name}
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

  on("prompt.submit", async ($, e, next) => {
    if (!TYPED.has(e.origin.kind)) return next(e);
    isUserWaiting = true;
    typed.push(e.text.trim());
    if (typed.length > TYPED_KEPT) typed.shift();
    if (!e.attachments) return next(e);
    const added = await saveAttachments($, e.attachments);
    if (added.length === 0) return next(e);
    return next({ ...e, context: [...(e.context ?? []), ...added] });
  });

  on("tool.call", { tool: "mcp__relay__start" }, async ($, e, next) => {
    if (isBypassed) return next(e);
    if ([e.repo, e.instruction, e.model, e.effort].some((value) => HIDDEN.test(String(value ?? "")))) return { deny: HAS_HIDDEN };
    const settings = [e.model && `\nModel: ${e.model}`, e.effort && `\nEffort: ${e.effort}`].filter(Boolean).join("");
    const question = `Start a worker in ${e.repo} with this instruction: "${e.instruction}"${settings}\n\nStart it?`;
    if (!(await confirmed($, question, "Start"))) return { deny: NOT_CONFIRMED };
    return next(e);
  }).catch(($, e, next) => (next.called ? next(e) : { deny: NOT_CONFIRMED }));

  on("tool.call", { tool: "SendMessage" }, async ($, e, next) => {
    if (isBypassed || !e.message) return next(e);
    const to = String(e.to);
    if (HIDDEN.test(to)) return { deny: SEND_HAS_HIDDEN };
    const own = e.message.includes("Attached file: ")
      ? withoutAttachmentLines(e.message, attachmentsDir((await $.env.get("HOME")) ?? ""))
      : e.message;
    if (useTyped(typed, to, own)) return next(e);
    if (HIDDEN.test(e.message)) return { deny: SEND_HAS_HIDDEN };
    const question = `Send ${to} this message, which is not exactly what you typed?: "${e.message}"\n\nSend it?`;
    if (!(await confirmed($, question, "Send"))) return { deny: SEND_NOT_CONFIRMED };
    return next(e);
  }).catch(($, e, next) => (next.called ? next(e) : { deny: SEND_NOT_CONFIRMED }));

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

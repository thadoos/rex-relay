import type { EngineInterface, Register } from "claude-code";
import { CLASSIFY_RULES, classifyRequest, parseVerdict, shortSummary, type Verdict } from "./classify";
import { TITLE_RULES, askDetail, formatReport, parseTitle, shortTitle, titleRequest, turnParts, unwrapPeer } from "./report";
import { fileLines, pathOutsideWork, shareFile } from "./share";
import { loadReports, newReportId, reportsDir, resolveReports, writeReport, writeStatus, type ReportState, type SharedFile } from "./store";

const TYPED = new Set(["composer", "bridge", "sdk"]);
const BLOCKED = new Set(["permission prompt", "input needed", "sandbox request", "goal proposal", "worker request"]);
const SHARE_FILE = "mcp__relay-worker__share_file";

type State = {
  prompts: string[];
  said: string[];
  sequence: number;
  blocks: string[];
  relayAddress?: string;
  ask?: { tool: string; input: unknown };
  waiting: boolean;
  files: SharedFile[];
  askedPaths: Set<string>;
};

async function identity($: EngineInterface) {
  const relay = await $.env.get("RELAY_NAME");
  const worker = await $.env.get("RELAY_WORKER");
  return relay && worker ? { relay, worker } : null;
}

async function currentTitle($: EngineInterface, state: State): Promise<string | undefined> {
  const key = `title:${await $.session.id()}`;
  const previous = (await $.store.get(key)) as string | undefined;
  if (state.prompts.length === 0) return previous;
  const prompt = state.prompts.splice(0).join("\n\n");
  let title = previous ?? shortTitle(prompt);
  try {
    const reply = await $.model.complete({ model: "haiku", system: TITLE_RULES, prompt: titleRequest(previous, prompt), maxTokens: 60, timeoutMs: 15000 });
    if (reply.isAnswered) title = parseTitle(reply.text) ?? title;
  } catch (error) {
    $.ui.log(`relay: task title unchanged: ${String(error)}`);
  }
  await $.store.set(key, title);
  return title;
}

type Identity = { relay: string; worker: string };

async function classify($: EngineInterface, dir: string, said: string[], reply: string): Promise<Verdict> {
  const open = (await loadReports($, dir)).filter((report) => !report.resolved && report.state === "needs-you");
  try {
    const answered = await $.model.complete({ model: "haiku", system: CLASSIFY_RULES, prompt: classifyRequest(open, said, reply), maxTokens: 200, timeoutMs: 15000 });
    const verdict = answered.isAnswered ? parseVerdict(answered.text, open.map((report) => report.id)) : null;
    if (verdict) return { ...verdict, summary: verdict.summary || shortSummary(reply), resolved: said.length ? verdict.resolved : [] };
  } catch (error) {
    $.ui.log(`relay: the reply was not labelled: ${String(error)}`);
  }
  return { state: "needs-you", summary: shortSummary(reply), resolved: [] };
}

type Content = { title?: string; parts: string[]; files: SharedFile[] };

async function record($: EngineInterface, state: State, who: Identity, entry: Content & { state: ReportState; summary: string }) {
  const at = await $.clock.now();
  state.sequence += 1;
  await writeReport($, await reportsDir($, who.relay, who.worker), {
    id: newReportId(at, state.sequence),
    at,
    title: entry.title ?? "",
    body: entry.parts.filter((part) => part.trim() !== "").join("\n\n"),
    state: entry.state,
    summary: entry.summary,
    resolved: false,
    files: entry.files,
  });
}

async function safely($: EngineInterface, action: () => Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    $.ui.log(`relay: the report files were not updated: ${String(error)}`);
  }
}

async function recordTurn($: EngineInterface, state: State, who: Identity, reason: string, hasText: boolean, content: Content) {
  const said = state.said.splice(0);
  const dir = await reportsDir($, who.relay, who.worker);
  if (reason === "error" || reason === "refusal") {
    await record($, state, who, { ...content, state: "failed", summary: reason === "error" ? "API error" : "the model refused" });
    return;
  }
  await resolveReports($, dir, (report) => report.state === "failed" || report.state === "waiting");
  if (reason === "aborted") {
    await record($, state, who, { ...content, state: "done", summary: "interrupted" });
    return;
  }
  if (!hasText && !said.length) {
    await record($, state, who, { ...content, state: "done", summary: "no reply" });
    return;
  }
  const verdict = await classify($, dir, said, content.parts.join("\n\n"));
  await resolveReports($, dir, (report) => verdict.resolved.includes(report.id));
  await record($, state, who, { ...content, state: verdict.state, summary: verdict.summary });
}

async function deliver($: EngineInterface, who: Identity, title: string | undefined, parts: string[]) {
  let failure: string;
  try {
    const sent = await $.session.send({ to: who.relay, text: formatReport(who.worker, title, parts) });
    if (sent.isDelivered) return;
    failure = sent.reason;
  } catch (error) {
    failure = String(error);
  }
  $.ui.log(`relay: the reply did not reach ${who.relay}: ${failure}`);
  try {
    await $.session.send({ to: who.relay, text: formatReport(who.worker, title, [`_A reply could not be forwarded. Read it in tab ${who.worker}. ${failure}_`]) });
  } catch (error) {
    $.ui.log(`relay: ${who.relay} is unreachable: ${String(error)}`);
  }
}

async function errorText($: EngineInterface): Promise<string | undefined> {
  const last = (await $.session.messages()).at(-1);
  return last?.role === "assistant" ? last.text : undefined;
}

export const register: Register = (on) => {
  const state: State = { prompts: [], said: [], sequence: 0, blocks: [], waiting: false, files: [], askedPaths: new Set() };

  on("session.start", async ($, e, next) => {
    if (await identity($)) {
      await $.tool.register({
        name: "share_file",
        description: "Show the user a file with your reply: a screenshot, a short screen recording, a PDF or another document. It reaches their phone when they are away from the desk. Use it when they ask to see something or when it shows the result better than words. Allowed: PNG, JPEG, GIF, WebP, MP4, MOV, PDF, HTML, Markdown, text, CSV and zip. Keep recordings short, prefer MP4, and capture only the relevant window or area, never the whole screen. Shared files may be uploaded, so never share anything that holds secrets.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Absolute path of the file" },
            caption: { type: "string", description: "One short line saying what the file shows" },
          },
          required: ["path"],
        },
        isDeferred: false,
      });
    }
    return next(e);
  });

  on("tool.check", { tool: SHARE_FILE }, async ($, e, next) => {
    const path = String((e.input as { path?: unknown }).path ?? "");
    const outside = await pathOutsideWork($, path).catch(() => undefined);
    if (outside === undefined) return next(e);
    state.askedPaths.add(outside);
    return { decision: "ask" as const, reason: `${outside} is outside this project and the temp folders. Share it with the user's phone?` };
  });

  on("tool.run", { tool: SHARE_FILE }, async ($, e) => {
    try {
      state.files.push(await shareFile($, String(e.path ?? ""), String(e.caption ?? ""), state.askedPaths));
      return { result: "Shared. The user gets the file with your reply when this turn ends." };
    } catch (error) {
      return { deny: `Not shared: ${error instanceof Error ? error.message : String(error)}` };
    }
  });

  on("prompt.submit", ($, e, next) => {
    if (TYPED.has(e.origin.kind) && !e.command && !e.text.startsWith("/")) {
      state.prompts.push(e.text);
      state.said.push(e.text);
    }
    return next(e);
  });

  on("session.receive", async ($, e, next) => {
    if (e.agentId === undefined && e.origin.kind === "peer") {
      const message = unwrapPeer(e.text);
      if (message.name === (await $.env.get("RELAY_NAME"))) {
        state.relayAddress = message.from;
        state.prompts.push(message.body);
        state.said.push(message.body);
      }
    }
    return next(e);
  });

  on("turn.start", async ($, e, next) => {
    if (e.agentId === undefined) {
      state.blocks = [];
      const isFirstTask = state.prompts.length === 0 && (await $.store.get(`title:${await $.session.id()}`)) === undefined;
      const { body } = unwrapPeer(e.text);
      if (isFirstTask && body.trim() !== "" && !body.startsWith("<")) state.prompts.push(body);
      const who = await identity($);
      if (who) await safely($, async () => writeStatus($, await reportsDir($, who.relay, who.worker), true));
    }
    return next(e);
  });

  on("turn.step", async function* ($, e, next) {
    const step = yield* next(e);
    if (e.agentId === undefined) state.blocks.push(step.answer);
    return step;
  });

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (e.agentId !== undefined) return result;
    const who = await identity($);
    if (!who) return result;
    const detail =
      e.reason === "error" ? await errorText($)
      : e.reason === "refusal" ? [e.refusal.category, e.refusal.explanation].filter(Boolean).join(": ")
      : undefined;
    const blocks = state.blocks.splice(0);
    const hasText = [e.answer, ...blocks].some((block) => block.trim() !== "");
    const files = state.files.splice(0);
    const parts = [...turnParts(who.worker, { reason: e.reason, answer: e.answer, detail }, blocks), ...files.map(fileLines)];
    const title = await currentTitle($, state);
    await safely($, () => recordTurn($, state, who, e.reason, hasText, { title, parts, files }));
    await safely($, async () => writeStatus($, await reportsDir($, who.relay, who.worker), false));
    await deliver($, who, title, parts);
    return result;
  });

  on("classic.PermissionRequest", ($, e, next) => {
    state.ask = { tool: e.tool_name, input: e.tool_input };
    return next(e);
  });

  on("session.state", async ($, e, next) => {
    const isBlocked = e.status === "waiting" && BLOCKED.has(e.waitingFor ?? "");
    const isNew = isBlocked && !state.waiting;
    const isOver = !isBlocked && state.waiting;
    state.waiting = isBlocked;
    const who = isNew || isOver ? await identity($) : null;
    if (who && isNew) {
      const detail = state.ask ? askDetail(state.ask.tool, state.ask.input) : "";
      const parts = [`_Waiting for you (${e.waitingFor}). Answer it in tab ${who.worker}._`, detail];
      const title = await currentTitle($, state);
      const summary = state.ask ? `approve ${state.ask.tool}` : String(e.waitingFor);
      await safely($, () => record($, state, who, { title, parts, files: [], state: "waiting", summary }));
      await deliver($, who, title, parts);
    }
    if (who && isOver) {
      await safely($, async () => resolveReports($, await reportsDir($, who.relay, who.worker), (report) => report.state === "waiting"));
    }
    if (!isBlocked) state.ask = undefined;
    return next(e);
  });

  on("session.end", async ($, e, next) => {
    const who = await identity($);
    if (who) await safely($, async () => writeStatus($, await reportsDir($, who.relay, who.worker), false));
    return next(e);
  });

  on("session.send", async ($, e, next) => {
    if (e.origin.kind !== "model") return next(e);
    const who = await identity($);
    if (!who || (e.to !== who.relay && e.to !== state.relayAddress)) return next(e);
    return { isDelivered: false, reason: `Not needed: everything you write in a turn is forwarded to ${who.relay} verbatim when the turn ends. Just write it.` };
  });
};

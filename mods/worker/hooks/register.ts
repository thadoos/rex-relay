import type { EngineInterface, Register } from "claude-code";
import { TITLE_RULES, askDetail, formatReport, parseTitle, shortTitle, titleRequest, turnParts, unwrapPeer } from "./report";

const TYPED = new Set(["composer", "bridge", "sdk"]);
const BLOCKED = new Set(["permission prompt", "input needed", "sandbox request", "goal proposal", "worker request"]);

type State = {
  prompts: string[];
  blocks: string[];
  relayAddress?: string;
  ask?: { tool: string; input: unknown };
  waiting: boolean;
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

async function deliver($: EngineInterface, state: State, parts: string[]) {
  const who = await identity($);
  if (!who) return;
  const title = await currentTitle($, state);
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
  const state: State = { prompts: [], blocks: [], waiting: false };

  on("prompt.submit", ($, e, next) => {
    if (TYPED.has(e.origin.kind) && !e.command && !e.text.startsWith("/")) state.prompts.push(e.text);
    return next(e);
  });

  on("session.receive", async ($, e, next) => {
    if (e.agentId === undefined && e.origin.kind === "peer") {
      const message = unwrapPeer(e.text);
      if (message.name === (await $.env.get("RELAY_NAME"))) {
        state.relayAddress = message.from;
        state.prompts.push(message.body);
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
    await deliver($, state, turnParts(who.worker, { reason: e.reason, answer: e.answer, detail }, state.blocks.splice(0)));
    return result;
  });

  on("classic.PermissionRequest", ($, e, next) => {
    state.ask = { tool: e.tool_name, input: e.tool_input };
    return next(e);
  });

  on("session.state", async ($, e, next) => {
    const isBlocked = e.status === "waiting" && BLOCKED.has(e.waitingFor ?? "");
    const isNew = isBlocked && !state.waiting;
    state.waiting = isBlocked;
    const who = isNew ? await identity($) : null;
    if (who) {
      const detail = state.ask ? askDetail(state.ask.tool, state.ask.input) : "";
      await deliver($, state, [`_Waiting for you (${e.waitingFor}). Answer it in tab ${who.worker}._`, detail]);
    }
    if (!isBlocked) state.ask = undefined;
    return next(e);
  });

  on("session.send", async ($, e, next) => {
    if (e.origin.kind !== "model") return next(e);
    const who = await identity($);
    if (!who || (e.to !== who.relay && e.to !== state.relayAddress)) return next(e);
    return { isDelivered: false, reason: `Not needed: everything you write in a turn is forwarded to ${who.relay} verbatim when the turn ends. Just write it.` };
  });
};

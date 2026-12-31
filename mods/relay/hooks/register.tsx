import { atom, read, update } from "claude-code";
import type { EngineInterface, PromptSubmitAttachment, Register } from "claude-code";
import { attachmentsDir, contextFor, expired, fileNameFor, isInFolder, isListedIn, withoutAttachmentLines, withoutSentFiles } from "./attachments";
import { deleteReports, loadWorkers, saveSession, sweepReports, writeNote } from "./files";
import { drawable, drawPanel, HOME_VIEW, type Actions, type CatchUp, type View } from "./panel";
import { firstText, questionId } from "./questions";
import { boardRows, describeWorker, isOpen, listedReports, type SharedFile, type Worker } from "./reports";

const TYPED = new Set(["composer", "bridge", "sdk"]);
const WRAPPER = /^<cross-session-message\b[^>]*>\n([\s\S]*)\n<\/cross-session-message>$/;
const HEADER = /^# (\[[^\]\n]+\][^\n]*)(?:\n|$)/;
const ESCAPED_TAG = /<\\(?=\/?\s*(?:cross-session-message|teammate-message)\b)/gi;

const ENVELOPE_END = /\n<\/cross-session-message>$/;
const ENVELOPE_BODY = /^(<cross-session-message\b[^>]*>\n)[\s\S]*(\n<\/cross-session-message>)$/;
const RETYPE_REQUEST = "[relay view] The user cannot see this report. Repeat it to them word for word, header included.";
const SHOWN_NOTICE = "[relay view] A report came in. Its full text is posted to the user in the reply below. Do not write, guess or summarise it.";

const SENDER_ADDRESS = /^<cross-session-message\b[^>]*?\sfrom="([^"]*)"/;
const SENDER_NAME = /^<cross-session-message\b[^>]*?\sfrom-name="([^"]*)"/;
const HIDDEN = /(?![\t\n])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;
const HAS_HIDDEN = "Not started: the instruction has hidden characters. Remove them before starting.";
const HEADER_NAME = /^\[([^\]]+)\]/;
const PANE = "reports";
const NOT_CONFIRMED = "The user did not confirm this start. Do not retry; tell them what you wanted to start.";
const SEND_NOT_CONFIRMED = "The user did not confirm this send. Do not retry; tell them what you wanted to send.";
const SEND_HAS_HIDDEN = "Not sent: the recipient or message has hidden characters, so the user did not confirm it. Do not retry; tell them what you wanted to send.";
const OPEN_REPORTS = "mcp__relay-view__open_reports";
const SHARED_FILES = "mcp__relay-view__shared_files";
const SHOW_CATCH_UP = "mcp__relay-view__show_catch_up";
const CLEAR_REPORTS = "mcp__relay-view__clear_reports";
const POLL_MS = 3000;
const TYPED_KEPT = 5;
const FILE_NOT_SHARED = "Only files a worker shared can be sent, and only unchanged. Do not retry.";
const ASKING_TOOLS = [
  "mcp__relay__add_repo",
  "mcp__relay__set_repo_desc",
  "mcp__relay__logs",
  "mcp__relay__open_pane",
  "mcp__relay__close_pane",
  "mcp__relay__close_session",
  "mcp__relay__run",
  "mcp__relay__interrupt",
  "mcp__relay__stop",
] as const;
const NOT_ASKED = "The user could not be asked, so nothing was done.";
const OUTCOME_UNKNOWN = "The user's answer was sent, but the outcome is unknown. Check with the sessions or panes tool before trying again.";
const filesRequest = (paths: readonly string[]) =>
  `[relay view] The user cannot see these files yet. Call SendUserFile once with these files, status "normal" and display "render". Write no text before the call, and only "-" after it unless it fails:\n${paths.join("\n")}`;

const board = atom({ plugin: "relay-view", key: "board" } as const, [] as Worker[], { shape: "board-1" });
const view = atom({ plugin: "relay-view", key: "view" } as const, HOME_VIEW, { shape: "view-2" });
const catchUp = atom({ plugin: "relay-view", key: "catchUp" } as const, { at: 0, sections: [] } as CatchUp, { shape: "catch-up-1" });
const answered = atom({ plugin: "relay-view", key: "answered" } as const, 0, { shape: "answered-1" });
const failure = atom({ plugin: "relay-view", key: "failure" } as const, "", { shape: "failure-1" });

const unescapeTags = (text: string) => text.replace(ESCAPED_TAG, "<");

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

const callRelay = async ($: EngineInterface, tool: string, args: Record<string, unknown>) => {
  const answer = await $.mcp.call("relay", tool, args, { asApp: true });
  return { text: firstText(answer.content) ?? "", isError: answer.isError };
};

const answerQuestions = async ($: EngineInterface, first: string) => {
  let id = first;
  let isSent = false;
  try {
    while (true) {
      isSent = false;
      const held = await callRelay($, "pending_question", { id });
      if (held.isError) throw new Error(held.text);
      const { message, options } = JSON.parse(held.text) as { message: string; options: string[] };
      const picked = await $.ui.ask(message, options).catch(() => "Cancel");
      const choice = options.includes(picked) ? picked : "Cancel";
      isSent = true;
      const outcome = await callRelay($, "answer_question", { id, choice });
      const again = questionId(outcome.text);
      if (again === undefined) {
        return outcome.isError ? { result: outcome.text, text: outcome.text, isError: true as const } : { result: outcome.text };
      }
      id = again;
    }
  } catch {
    return { result: isSent ? OUTCOME_UNKNOWN : NOT_ASKED };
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

const readMedia = async ($: EngineInterface, id: string) => {
  const slices: string[] = [];
  let offset = 0;
  while (true) {
    const media = await $.prompt.media({ id, offset });
    if (media.deny !== undefined) throw new Error(media.deny);
    if (media.unreadable !== undefined) throw new Error(media.unreadable);
    slices.push(media.base64);
    if (media.next === undefined) return { mediaType: media.mediaType, base64: slices.join("") };
    offset = media.next;
  }
};

const isUnchanged = async ($: EngineInterface, file: SharedFile) => {
  const entry = await $.fs.stat(file.path).catch(() => undefined);
  return entry?.kind === "file" && !entry.isLink && entry.size === file.size && entry.mtimeMs === file.mtimeMs;
};

const sharedFiles = async ($: EngineInterface, name: string) => {
  const dir = attachmentsDir((await $.env.get("HOME")) ?? "");
  const listed = (await loadWorkers($))
    .filter((worker) => !name || worker.name === name)
    .flatMap((worker) => worker.reports.flatMap((report) => report.files.map((file) => ({ worker: worker.name, title: report.title, at: report.at, file }))))
    .sort((a, b) => b.at - a.at);
  const found: typeof listed = [];
  for (const one of listed) if (isInFolder(one.file.path, dir) && (await isUnchanged($, one.file))) found.push(one);
  return found;
};

const areShared = async ($: EngineInterface, files: readonly string[]) => {
  const known = new Set((await sharedFiles($, "")).map(({ file }) => file.path));
  return files.length > 0 && files.every((file) => known.has(file));
};

const saveAttachment = async ($: EngineInterface, id: string | undefined, index: number) => {
  const home = await $.env.get("HOME");
  if (!home) throw new Error("HOME is not set");
  if (!id) throw new Error("it has no id");
  const media = await readMedia($, id);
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

type Session = {
  drafts: Map<string, string>;
  isSending: boolean;
  isDismissed: boolean;
  isPlaced: boolean;
  isRemote: boolean;
  writing: Promise<unknown>;
  lastRead?: { at: number; ids: Map<string, string[]> };
  unviewed?: string[];
};

async function refresh($: EngineInterface, session: Session) {
  const workers = await loadWorkers($);
  if (JSON.stringify(workers) !== JSON.stringify(await read($, board))) await update($, board, () => workers);
  const waiting = boardRows(workers).filter((row) => row.status === "needs-you" || row.status === "failed").length;
  $.ui.status(!session.isDismissed && session.isPlaced ? undefined : waiting ? `${waiting} ${waiting === 1 ? "worker needs" : "workers need"} you - /reports` : undefined);
  return workers;
}

async function open($: EngineInterface, session: Session, focus = false) {
  if (focus) session.isDismissed = false;
  if (!session.isDismissed) session.isPlaced = (await $.ui.open({ id: PANE, title: "Reports", ...(focus ? { focus: true as const } : {}) })).isPlaced;
  await refresh($, session);
}

function markSeen($: EngineInterface, session: Session, name: string, ids?: string[]) {
  const result = session.writing.then(async () => {
    const worker = (await loadWorkers($)).find((one) => one.name === name);
    if (!worker) return;
    const present = worker.reports.map((report) => report.id);
    const seen = present.filter((id) => worker.seen.includes(id) || !ids || ids.includes(id));
    await writeNote($, name, { address: worker.address, seen });
    await refresh($, session);
  });
  session.writing = result.catch(() => undefined);
  return result;
}

function remember($: EngineInterface, session: Session, name: string, address: string) {
  const result = session.writing.then(async () => {
    const worker = (await loadWorkers($)).find((one) => one.name === name);
    if (worker && address && worker.address !== address) await writeNote($, name, { address, seen: worker.seen });
    return worker !== undefined;
  });
  session.writing = result.catch(() => undefined);
  return result;
}

async function show($: EngineInterface, change: Partial<View>) {
  await update($, failure, () => "");
  await update($, view, (held) => ({ ...held, ...change }));
  await $.ui.scroll({ to: "start", in: PANE }).catch(() => undefined);
}

async function markCatchUpSeen($: EngineInterface, session: Session, names: string[]) {
  for (const name of names) await markSeen($, session, name, session.lastRead?.ids.get(name) ?? []);
}

async function openWorker($: EngineInterface, session: Session, name: string) {
  const worker = (await refresh($, session)).find((one) => one.name === name);
  if (!worker) return show($, { screen: "board" });
  const report = listedReports(worker, false)[0];
  await show($, { screen: "worker", worker: name, report: report?.id ?? "", history: false });
  const finished = worker.reports.filter((one) => !isOpen(one)).map((one) => one.id);
  await markSeen($, session, name, report ? [report.id, ...finished] : finished);
}

async function page($: EngineInterface, session: Session, step: number) {
  const held = await read($, view);
  if (held.screen === "catchup") {
    const count = (await read($, catchUp)).sections.length;
    return show($, { section: Math.min(Math.max(held.section + step, 0), count - 1) });
  }
  const worker = (await read($, board)).find((one) => one.name === held.worker);
  if (!worker) return;
  const listed = listedReports(worker, held.history);
  const at = listed.findIndex((report) => report.id === held.report);
  const report = listed[Math.min(Math.max(at + step, 0), listed.length - 1)];
  if (!report) return;
  await show($, { report: report.id });
  await markSeen($, session, worker.name, [report.id]);
}

async function toggleHistory($: EngineInterface, session: Session) {
  const held = await read($, view);
  const worker = (await read($, board)).find((one) => one.name === held.worker);
  if (!worker) return;
  const history = !held.history;
  const report = listedReports(worker, history).at(history ? -1 : 0);
  await show($, { history, report: report?.id ?? "" });
  if (report) await markSeen($, session, worker.name, [report.id]);
}

async function clearUpdates($: EngineInterface, session: Session) {
  for (const worker of await refresh($, session)) {
    const updates = worker.reports.filter((report) => !isOpen(report)).map((report) => report.id);
    await markSeen($, session, worker.name, updates);
  }
}

async function leaveAfterReply($: EngineInterface) {
  const held = await read($, view);
  if (held.screen === "catchup" && held.section + 1 < (await read($, catchUp)).sections.length) {
    await show($, { section: held.section + 1 });
    return;
  }
  await show($, { screen: "board" });
  if (held.screen === "catchup") await $.ui.close({ id: PANE });
}

async function send($: EngineInterface, session: Session, name: string, message: string) {
  if (session.isSending || message.trim() === "") return;
  session.isSending = true;
  try {
    const to = (await refresh($, session)).find((one) => one.name === name)?.address;
    let reason: string | undefined;
    try {
      if (!to) reason = "the report has no sender address";
      else {
        const sent = await $.session.send({ to, text: message });
        if (!sent.isDelivered) reason = sent.reason;
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    if (reason !== undefined) {
      session.drafts.set(name, message);
      await update($, failure, () => `Not sent to ${name}: ${reason}`);
      return;
    }
    session.drafts.delete(name);
    await update($, failure, () => "");
    await update($, answered, (count) => count + 1);
    await markSeen($, session, name);
    $.ui.toast(`Sent to ${name}`);
    await leaveAfterReply($);
  } finally {
    session.isSending = false;
  }
}

async function clear($: EngineInterface, session: Session, name: string, ids: string[]) {
  await deleteReports($, name, ids);
  session.drafts.delete(name);
  await refresh($, session);
}

async function done($: EngineInterface, session: Session, name: string) {
  const reports = (await refresh($, session)).find((one) => one.name === name)?.reports ?? [];
  const unanswered = reports.filter(isOpen).length;
  if (unanswered && !(await confirmed($, `${name} still has ${unanswered} unanswered. Delete all its reports?`, "Delete"))) return;
  await clear($, session, name, reports.map((report) => report.id));
  await show($, { screen: "board" });
}

const actions = ($: EngineInterface, session: Session): Actions => ({
  openWorker: (name) => openWorker($, session, name),
  page: (step) => page($, session, step),
  back: () => show($, { screen: "board" }),
  toggleAll: async () => show($, { showAll: !(await read($, view)).showAll }),
  toggleHistory: () => toggleHistory($, session),
  clearUpdates: () => clearUpdates($, session),
  draft: (name, text) => void session.drafts.set(name, text),
  send: (name, text) => send($, session, name, text),
  done: (name) => done($, session, name),
});

export const register: Register = (on, options) => {
  const display = options.display ?? "reply";
  const asReply = display === "reply";
  const isBypassed = options.confirm === "never";
  const pending: string[] = [];
  let isReportTurn = false;
  let isUserWaiting = false;
  let awaitsFiles = false;
  const session: Session = { drafts: new Map(), isSending: false, isDismissed: false, isPlaced: true, isRemote: false, writing: Promise.resolve() };
  const typed: string[] = [];

  on("session.receive", async ($, e, next) => {
    const isReport = e.agentId === undefined && e.origin.kind === "peer" && e.origin.plugin === "relay-worker";
    const header = isReport ? (HEADER.exec(unescapeTags(WRAPPER.exec(e.text)?.[1] ?? e.text))?.[1] ?? "") : "";
    const name = isReport ? SENDER_NAME.exec(e.text)?.[1] || HEADER_NAME.exec(header)?.[1] || "" : "";
    const toSend = isReport
      ? await sharedFiles($, name)
          .then((shared) => shared.map(({ file }) => file).filter((file) => isListedIn(e.text, file.path)))
          .catch(() => [])
      : [];
    if (isReport) {
      const isStored = await remember($, session, name, SENDER_ADDRESS.exec(e.text)?.[1] ?? "").catch(() => false);
      if (isStored) {
        await open($, session);
        if (display === "panel" && toSend.length === 0) return { consumed: "shown in the reports panel" };
      }
    }
    const requests = [...(isReport && display === "retype" ? [RETYPE_REQUEST] : []), ...(toSend.length > 0 ? [filesRequest(toSend.map((file) => file.path))] : [])];
    const isPosted = isReport && asReply && toSend.length > 0 && ENVELOPE_BODY.test(e.text);
    const text = isPosted
      ? e.text.replace(ENVELOPE_BODY, (_, start, end) => `${start}${[SHOWN_NOTICE, ...requests].join("\n\n")}${end}`)
      : e.text.replace(ENVELOPE_END, (end) => (requests.length > 0 ? `\n\n${requests.join("\n\n")}${end}` : end));
    const given = { ...e, text };
    if (isReport && display === "retype") return next(given);
    const result = await next(given);
    if (isReport && asReply && result.consumed === undefined) {
      pending.push(withoutSentFiles(unescapeTags(WRAPPER.exec(e.text)?.[1] ?? e.text), toSend));
      if (toSend.length > 0) awaitsFiles = true;
    }
    return result;
  });

  on("session.start", async ($, e, next) => {
    await sweep($);
    await sweepReports($).catch(() => undefined);
    await $.command.register({ name: "reports", description: "Show the reports board, or one worker's reports", argumentHint: "[worker]" });
    await $.tool.register({
      name: "open_reports",
      description: "Read the worker reports that still need the user, for one worker or all",
      inputSchema: { type: "object", properties: { worker: { type: "string" } } },
      isDeferred: false,
      isReadOnly: true,
    });
    await $.tool.register({
      name: "shared_files",
      description: "List the files workers shared in their reports, such as screenshots, recordings and documents, finished reports included, newest first, with captions and paths",
      inputSchema: { type: "object", properties: { worker: { type: "string" } } },
      isDeferred: false,
      isReadOnly: true,
    });
    await $.tool.register({
      name: "show_catch_up",
      description: "Show your compiled catch-up in the reports panel, one section per worker, in Markdown",
      inputSchema: {
        type: "object",
        properties: { sections: { type: "array", minItems: 1, items: { type: "object", properties: { worker: { type: "string" }, text: { type: "string" } }, required: ["worker", "text"] } } },
        required: ["sections"],
      },
      isDeferred: false,
    });
    await $.tool.register({
      name: "clear_reports",
      description: "Delete one worker's reports, only when the user asks. The user is asked to confirm",
      inputSchema: { type: "object", properties: { worker: { type: "string" } }, required: ["worker"] },
      isDeferred: false,
      isDestructive: true,
    });
    if ((await refresh($, session)).length > 0) await open($, session);
    $.clock.every(POLL_MS, () => void refresh($, session).catch(() => undefined));
    return next(e);
  });

  on("command.run", { command: "reports" }, async ($, e) => {
    const name = e.args.trim();
    const workers = await refresh($, session);
    if (name && !workers.some((worker) => worker.name === name)) return { text: `No reports from ${name}.` };
    await open($, session, true);
    const unviewed = session.unviewed;
    session.unviewed = undefined;
    if (name) await openWorker($, session, name);
    else if (unviewed) {
      await show($, { screen: "catchup", section: 0 });
      await markCatchUpSeen($, session, unviewed);
    } else await show($, { screen: "board" });
    return {};
  });

  on("ui.close", { id: PANE }, async ($, e, next) => {
    const result = await next(e);
    if (e.origin.kind === "person") session.isDismissed = true;
    return result;
  });

  on("ui.render", { component: "Pane", requestId: PANE }, async ($, e) =>
    drawPanel(
      $.ui.resolve(e),
      {
        workers: await read($, board),
        view: await read($, view),
        catchUp: await read($, catchUp),
        error: await read($, failure),
        inputKey: `reply-${await read($, answered)}`,
        draft: (name) => session.drafts.get(name) ?? "",
      },
      actions($, session),
    ),
  );

  on("tool.check", { tool: OPEN_REPORTS }, () => ({ decision: "allow" as const }));
  on("tool.check", { tool: SHARED_FILES }, () => ({ decision: "allow" as const }));
  on("tool.check", { tool: SHOW_CATCH_UP }, () => ({ decision: "allow" as const }));
  on("tool.check", { tool: CLEAR_REPORTS }, () => ({ decision: "allow" as const }));

  on("tool.run", { tool: OPEN_REPORTS }, async ($, e) => {
    const name = String(e.worker ?? "");
    const workers = (await refresh($, session)).filter((worker) => (name ? worker.name === name : worker.working || worker.reports.some(isOpen)));
    const ids = new Map(workers.map((worker) => [worker.name, worker.reports.map((report) => report.id)]));
    session.lastRead = { at: await $.clock.now(), ids };
    if (!workers.length) return { result: name ? `${name} has no reports.` : "Nothing needs the user." };
    return { result: workers.map(describeWorker).join("\n\n") };
  });

  on("tool.run", { tool: SHARED_FILES }, async ($, e) => {
    const found = (await sharedFiles($, String(e.worker ?? ""))).map(({ worker, title, file }) => {
      const about = [title, file.caption].filter(Boolean).join(" - ");
      return `[${worker}] ${about}\nAttached file: ${file.path}`;
    });
    return { result: found.join("\n\n") || "No shared files." };
  });

  on("tool.run", { tool: SHOW_CATCH_UP }, async ($, e) => {
    const workers = await refresh($, session);
    const given = (Array.isArray(e.sections) ? e.sections : []) as CatchUp["sections"];
    const sections = given.filter((section) => workers.some((worker) => worker.name === section.worker));
    if (!sections.length) return { deny: "No section names a worker with reports." };
    const inChat = "The user cannot see the panel now. Write the catch-up as your reply instead.";
    if (session.isRemote) return { result: inChat };
    const at = session.lastRead?.at ?? (await $.clock.now());
    await update($, catchUp, () => ({ at, sections }));
    await show($, { screen: "catchup", section: 0 });
    const isShown = await open($, session, true).then(
      () => true,
      () => false,
    );
    if (!isShown) return { result: inChat };
    const names = sections.map((section) => section.worker);
    if (!session.isPlaced) {
      session.unviewed = names;
      return { result: "Saved, but the terminal is too narrow for the panel to open by itself. Tell the user to type /reports to see it. Do not write the catch-up in chat." };
    }
    session.unviewed = undefined;
    await markCatchUpSeen($, session, names);
    return { result: "Shown in the reports panel. Do not repeat it in chat; say only that it is there." };
  });

  on("tool.run", { tool: CLEAR_REPORTS }, async ($, e) => {
    const name = String(e.worker ?? "");
    const worker = (await refresh($, session)).find((one) => one.name === name);
    if (!worker) return { result: `${name} has no reports.` };
    const unanswered = worker.reports.filter(isOpen).length;
    const question = `Delete all reports from ${name}?${unanswered ? ` ${unanswered} still unanswered.` : ""}`;
    if (!(await confirmed($, question, "Delete"))) return { result: "The user did not confirm. Nothing was deleted." };
    await clear($, session, name, worker.reports.map((report) => report.id));
    return { result: `Deleted the reports from ${name}.` };
  });

  on("tool.call", { tool: "SendMessage" }, async ($, e, next) => {
    const result = await next(e);
    if (e.message && !result.deny && !result.isError) {
      const to = String(e.to);
      const worker = (await loadWorkers($).catch(() => [])).find((one) => one.name === to || one.address === to);
      if (worker) await markSeen($, session, worker.name).catch(() => undefined);
    }
    return result;
  });

  on("prompt.submit", async ($, e, next) => {
    if (!TYPED.has(e.origin.kind)) return next(e);
    session.isRemote = e.origin.kind === "bridge";
    isUserWaiting = true;
    typed.push(e.text.trim());
    if (typed.length > TYPED_KEPT) typed.shift();
    await saveSession($).catch(() => undefined);
    if (!e.attachments) return next(e);
    const added = await saveAttachments($, e.attachments);
    if (added.length === 0) return next(e);
    return next({ ...e, context: [...(e.context ?? []), ...added] });
  });

  on("tool.call", { tool: "mcp__relay__start" }, async ($, e, next) => {
    if (isBypassed) return next(e);
    if ([e.repo, e.instruction, e.model, e.effort].some((value) => HIDDEN.test(String(value ?? "")))) return { deny: HAS_HIDDEN };
    const settings = [e.model && `\nModel: ${e.model}`, e.effort && `\nEffort: ${e.effort}`, e.remote !== undefined && `\nRemote Control: ${e.remote ? "on" : "off"}`].filter(Boolean).join("");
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

  on("tool.call", { tool: ASKING_TOOLS }, async ($, e, next) => {
    const ran = await next(e);
    if (ran.deny !== undefined || ran.isError) return ran;
    const id = questionId(firstText(ran.result) ?? ran.text);
    return id === undefined ? ran : answerQuestions($, id);
  }).catch(($, e, next) => (next.called ? next(e) : { deny: NOT_ASKED }));

  on("tool.call", { tool: "SendUserFile" }, async ($, e, next) =>
    (await areShared($, e.files)) ? next(e) : { deny: FILE_NOT_SHARED },
  ).catch(($, e, next) => (next.called ? next(e) : { deny: FILE_NOT_SHARED }));

  on("turn.start", ($, e, next) => {
    if (e.agentId === undefined) isReportTurn = pending.length > 0 && WRAPPER.test(e.text);
    return next(e);
  });

  on("turn.step", async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e);
    const skipsModel = isReportTurn && e.index === 0 && !isUserWaiting && !awaitsFiles && pending.length > 0;
    isUserWaiting = false;
    if (pending.length === 0) return yield* next(e);
    awaitsFiles = false;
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
        <Markdown text={drawable(unescapeTags(e.props.text.slice(match[0].length)))} />
      </Box>
    );
  });
};

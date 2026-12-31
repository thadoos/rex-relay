import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EFFORTS, makeTools, MAX_LOG_LINES, type Effort, type ToolDeps } from "./tools.ts";
import { SIDES, type Side } from "./rex.ts";

export type ServerDeps = Omit<ToolDeps, "confirm" | "choose">;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

class Question extends Error {
  options: string[];
  constructor(message: string, options: string[]) {
    super(message);
    this.options = options;
  }
}

type Pending = { message: string; options: string[]; run: () => Promise<string> };

const APP_ONLY = { ui: { visibility: ["app"] } };
const failed = (t: string) => ({ ...text(t), isError: true });
const noQuestion = (id: string) => failed(`There is no pending question ${id}.`);

export function createRelayServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: "relay", version: "1.0.0" });
  const answering = new AsyncLocalStorage<{ message: string; choice: string }>();
  const questions = new Map<string, Pending>();

  const attempt = async (run: () => Promise<string>) => {
    try {
      return text(await run());
    } catch (error) {
      if (error instanceof Question) {
        const id = randomUUID();
        questions.set(id, { message: error.message, options: error.options, run });
        return text(`[relay question ${id}] Waiting for the user's answer. Nothing was done yet.`);
      }
      return failed(error instanceof Error ? error.message : String(error));
    }
  };

  const guarded = <A>(fn: (args: A) => Promise<string>) => (args: A) => attempt(() => fn(args));

  const answerTo = (message: string, options: string[]): string => {
    const answer = answering.getStore();
    if (answer?.message === message) return answer.choice;
    throw new Question(message, [...options, "Cancel"]);
  };

  const confirm = async (message: string, yes: string): Promise<boolean> => answerTo(message, [yes]) === yes;

  const choose = async (message: string, options: string[]): Promise<string | null> => {
    const choice = answerTo(message, options);
    return options.includes(choice) ? choice : null;
  };

  const tools = makeTools({ ...deps, confirm, choose });

  server.registerTool(
    "repos",
    { description: "List registered repos with their paths, descriptions and own model or effort, and the model suggestions mode." },
    guarded(() => tools.repos()),
  );
  server.registerTool(
    "add_repo",
    {
      description: "Register a repo after the user confirms in a pop-up. Use only when the user asks to register one.",
      inputSchema: {
        path: z.string().describe("Folder inside the repo"),
        name: z.string().optional().describe("Name to register it under; defaults to the folder name"),
        desc: z.string().optional().describe("Short description to help pick the repo later"),
      },
    },
    guarded((a: { path: string; name?: string; desc?: string }) => tools.addRepo(a)),
  );
  server.registerTool(
    "set_repo_desc",
    {
      description: "Set or clear the description of an already registered repo after the user confirms in a pop-up. Use only when the user asks.",
      inputSchema: {
        repo: z.string().describe("Registered repo name"),
        desc: z.string().describe("New description; an empty string clears it"),
      },
    },
    guarded((a: { repo: string; desc: string }) => tools.setRepoDesc(a)),
  );
  server.registerTool(
    "start",
    {
      description: "Start a worker Claude session in a registered repo, in its own tab of that repo's Rex session, with the user's instruction verbatim.",
      inputSchema: {
        repo: z.string().describe("Registered repo name"),
        instruction: z.string().describe("The user's instruction, verbatim"),
        model: z.string().optional().describe("Model for the worker, only if the user named one or model suggestions call for one (e.g. opus, sonnet, haiku)"),
        effort: z.enum(EFFORTS).optional().describe("Thinking effort for the worker, only if the user named one or model suggestions call for one"),
        remote: z.boolean().optional().describe("Whether the worker can be opened from the Claude app through Remote Control, only if the user said so: false for a local-only worker"),
      },
    },
    guarded((a: { repo: string; instruction: string; model?: string; effort?: Effort; remote?: boolean }) => tools.start(a)),
  );
  server.registerTool(
    "sessions",
    { description: "Check live on every worker: repo, status, first instruction, recent tasks, and what is on its screen right now. Call it every time the user asks about a worker's status, progress or current work, even if you checked earlier or a report already covers it. Also call it before routing a task to a repo that has workers." },
    guarded(() => tools.sessions()),
  );
  const paneName = z.string().describe('A pane name from the panes tool: a worker, a pane the relay opened, one of the user\'s panes, or "me" for the relay\'s own pane');
  const side = z.enum(SIDES).optional().describe("Where to put it; default right");
  const ratio = z.number().int().min(1).max(99).optional().describe("Percent of the split for the moved or new pane; default 50");

  server.registerTool(
    "logs",
    {
      description: "Read the last lines of a pane's terminal live. Use it when the screen shown by sessions is not enough to answer.",
      inputSchema: { pane: paneName, lines: z.number().int().min(1).max(MAX_LOG_LINES).optional() },
    },
    guarded((a: { pane: string; lines?: number }) => tools.logs(a)),
  );
  server.registerTool(
    "focus",
    {
      description: "Bring a pane's Rex tab to the front so the user can see it or answer its prompt. Changes only what is shown.",
      inputSchema: { pane: paneName },
    },
    guarded((a: { pane: string }) => tools.focus(a)),
  );
  server.registerTool(
    "place",
    {
      description: "Move a pane next to another pane, in the same tab. Works across Rex sessions: the moved pane joins next_to's session. Layout only.",
      inputSchema: { pane: paneName, next_to: paneName, side, ratio },
    },
    guarded((a: { pane: string; next_to: string; side?: Side; ratio?: number }) => tools.place(a)),
  );
  server.registerTool(
    "own_tab",
    { description: "Move a pane back into a tab of its own, in its repo's Rex session if it has a repo. Layout only.", inputSchema: { pane: paneName } },
    guarded((a: { pane: string }) => tools.ownTab(a)),
  );
  server.registerTool(
    "zoom",
    {
      description: "Make a pane fill its tab (on, the default) or restore the split (on: false). Layout only.",
      inputSchema: { pane: paneName, on: z.boolean().optional() },
    },
    guarded((a: { pane: string; on?: boolean }) => tools.zoom(a)),
  );
  server.registerTool(
    "swap",
    {
      description: "Swap the positions of two panes, also across Rex sessions. Layout only.",
      inputSchema: { pane: paneName, other: paneName },
    },
    guarded((a: { pane: string; other: string }) => tools.swap(a)),
  );
  server.registerTool(
    "show_all",
    { description: "Put every worker into one tab in a two-column grid, in the oldest worker's Rex session, and show it. Layout only." },
    guarded(() => tools.showAll()),
  );
  server.registerTool(
    "open_pane",
    {
      description:
        "Open a terminal in a registered repo, as a new tab in that repo's Rex session or beside a pane (next_to), optionally running a command. A command saved for that repo runs directly; any other command text asks the user first (run once, or run and save). To run something in a terminal that is already open, use run.",
      inputSchema: {
        repo: z.string().optional().describe("Registered repo to open it in; defaults to next_to's repo"),
        next_to: paneName.optional().describe('Worker name or "me" to split beside; omit for a new tab'),
        side,
        ratio,
        command: z.string().optional().describe("A saved command name for that repo, or the user's exact command text"),
        save_as: z.string().optional().describe("Name to offer for saving a new command"),
      },
    },
    guarded((a: { repo?: string; next_to?: string; side?: Side; ratio?: number; command?: string; save_as?: string }) => tools.openPane(a)),
  );
  server.registerTool(
    "panes",
    {
      description: "List panes by Rex session and tab: the relay (me), workers, panes the relay opened, and the user's own panes in the relay's session or a registered repo's session, with what each is running and where.",
      inputSchema: {},
    },
    guarded(() => tools.panes()),
  );
  server.registerTool(
    "close_pane",
    {
      description: "Close a pane that is not a worker. An idle shell the relay opened closes at once; any other pane asks the user in a pop-up first. Use only when the user asks.",
      inputSchema: { pane: paneName },
    },
    guarded((a: { pane: string }) => tools.closePane(a)),
  );
  server.registerTool(
    "close_session",
    {
      description: "Close a Rex session (one entry in the Rex sidebar, usually named after a repo). With no name, closes every empty session named after a repo. Asks the user in a pop-up first when terminals are open in it, and refuses while workers are in it. Use only when the user asks.",
      inputSchema: { session: z.string().optional().describe("The Rex session's name, usually the repo name; leave out to close all empty ones") },
    },
    guarded((a: { session?: string }) => tools.closeSession(a)),
  );
  server.registerTool(
    "run",
    {
      description: "Type one command into an open terminal that is at its shell prompt, and return its output. Always asks the user in a pop-up first. Never works in a worker's or any Claude session's pane. Use only when the user asks to run something in an open terminal.",
      inputSchema: { pane: paneName, command: z.string().describe("The user's exact command text, one line") },
    },
    guarded((a: { pane: string; command: string }) => tools.run(a)),
  );
  server.registerTool(
    "interrupt",
    {
      description: "Press Ctrl+C once in an open terminal to stop what is running there. Always asks the user in a pop-up first. Never works in a worker's or any Claude session's pane. Use only when the user asks.",
      inputSchema: { pane: paneName },
    },
    guarded((a: { pane: string }) => tools.interrupt(a)),
  );
  server.registerTool(
    "stop",
    {
      description: "Close a worker's tab. Use only when the user asks.",
      inputSchema: { worker: z.string() },
    },
    guarded((a: { worker: string }) => tools.stop(a)),
  );
  server.registerTool(
    "pending_question",
    { description: "Read a question waiting for the user's answer.", inputSchema: { id: z.string() }, _meta: APP_ONLY },
    async ({ id }) => {
      const pending = questions.get(id);
      if (!pending) return noQuestion(id);
      return text(JSON.stringify({ message: pending.message, options: pending.options }));
    },
  );
  server.registerTool(
    "answer_question",
    { description: "Apply the user's answer to a pending question.", inputSchema: { id: z.string(), choice: z.string() }, _meta: APP_ONLY },
    async ({ id, choice }) => {
      const pending = questions.get(id);
      if (!pending) return noQuestion(id);
      questions.delete(id);
      if (choice === "Cancel" || !pending.options.includes(choice)) return text("The user did not confirm. Nothing was done.");
      return answering.run({ message: pending.message, choice }, () => attempt(pending.run));
    },
  );

  return server;
}

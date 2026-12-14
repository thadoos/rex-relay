import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EFFORTS, makeTools, MAX_LOG_LINES, type Effort, type ToolDeps } from "./tools.ts";

export type ServerDeps = Omit<ToolDeps, "confirm">;

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

const guarded = <A>(fn: (args: A) => Promise<string>) => async (args: A) => {
  try {
    return text(await fn(args));
  } catch (error) {
    return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
  }
};

export function createRelayServer(deps: ServerDeps): McpServer {
  const server = new McpServer({ name: "relay", version: "1.0.0" });

  const confirm = async (message: string): Promise<boolean> => {
    if (!server.server.getClientCapabilities()?.elicitation) {
      throw new Error("This Claude Code session cannot show confirmation pop-ups. Nothing registered. Ask the user to run relay-repos add instead.");
    }
    const r = await server.server.elicitInput({
      message,
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Register it" } },
        required: ["confirm"],
      },
    });
    return r.action === "accept" && r.content?.confirm === true;
  };

  const tools = makeTools({ ...deps, confirm });

  server.registerTool(
    "repos",
    { description: "List registered repos with their paths and descriptions." },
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
    "start",
    {
      description: "Start a worker Claude session in a registered repo, in its own Rex tab, with the user's instruction verbatim.",
      inputSchema: {
        repo: z.string().describe("Registered repo name"),
        instruction: z.string().describe("The user's instruction, verbatim"),
        model: z.string().optional().describe("Model for the worker, only if the user named one (e.g. opus, sonnet, haiku)"),
        effort: z.enum(EFFORTS).optional().describe("Thinking effort for the worker, only if the user named one"),
      },
    },
    guarded((a: { repo: string; instruction: string; model?: string; effort?: Effort }) => tools.start(a)),
  );
  server.registerTool(
    "sessions",
    { description: "List live workers with their repo, status, and starting instruction." },
    guarded(() => tools.sessions()),
  );
  server.registerTool(
    "logs",
    {
      description: "Show the last lines of a worker's terminal.",
      inputSchema: {
        worker: z.string(),
        lines: z.number().int().min(1).max(MAX_LOG_LINES).optional(),
      },
    },
    guarded((a: { worker: string; lines?: number }) => tools.logs(a)),
  );
  server.registerTool(
    "stop",
    {
      description: "Close a worker's tab. Use only when the user asks.",
      inputSchema: { worker: z.string() },
    },
    guarded((a: { worker: string }) => tools.stop(a)),
  );

  return server;
}

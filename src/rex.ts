import { ExecError, realExec, type Exec } from "./exec.ts";

export type { Exec } from "./exec.ts";

export const DEFAULT_REX = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
export const SIDES = ["right", "left", "above", "below"] as const;

export type Side = (typeof SIDES)[number];
export type FocusResult = "shown" | "no-app" | "app-locked";
export type TerminalRequest = {
  session: string;
  cwd: string;
  label: string;
  argv?: string[];
  anchor?: { blockId: string; side: Side; ratio?: number };
};

export type SessionRequest = {
  label: string;
  cwd: string;
  tab?: string;
  argv?: string[];
  noShell?: boolean;
};

export type SessionRef = { id: string; label: string };
export type BlockInfo = { windowId: string; label: string };
export type Program = { name?: string; cwd?: string; pid?: number };
export type InputMode = { echo: boolean; canonical: boolean };
export type Process = { pid: number; args: string };

export interface Rex {
  openTab(o: { session: string; label: string; cwd: string; argv: string[] }): Promise<{ windowId: string; blockId: string }>;
  blocks(session: string): Promise<Map<string, BlockInfo> | null>;
  program(session: string, blockId: string): Promise<Program>;
  capture(session: string, blockId: string, unwrap?: boolean): Promise<string>;
  input(session: string, blockId: string): Promise<InputMode>;
  sendText(session: string, blockId: string, text: string): Promise<void>;
  sendKey(session: string, blockId: string, key: string): Promise<void>;
  closeBlock(session: string, blockId: string): Promise<void>;
  closeIfEmpty(session: string): Promise<boolean>;
  closeSession(session: string): Promise<void>;
  focusBlock(session: string, blockId: string, windowId: string): Promise<FocusResult>;
  moveBlock(session: string, blockId: string, side: Side, anchorId: string, ratio?: number): Promise<void>;
  swapBlocks(session: string, a: string, b: string): Promise<void>;
  zoomBlock(session: string, blockId: string, on: boolean): Promise<void>;
  moveToNewTab(session: string, blockId: string, label: string, cwd: string): Promise<string>;
  moveWindow(windowId: string, from: string, to: string): Promise<void>;
  openTerminal(o: TerminalRequest): Promise<{ blockId: string; windowId?: string }>;
  sessions(): Promise<SessionRef[]>;
  newSession(o: SessionRequest): Promise<{ session: string; windowId: string; blockId: string }>;
}

type NewSession = { session_id: string; initial_windows: Array<{ window_id: string; block_ids: string[] }> };
type BlockList = { blocks: Array<{ block_id: string; window_id: string; label?: string }> };
type ProcessInfo = { foreground?: { name?: string; cwd?: string; pid?: number } };
type SessionList = { sessions: Array<{ session_id: string; label: string }> };
type ClientList = { clients: Array<{ client_id: string; info?: { kind?: string }; connection_state?: string }> };

export function realRex(bin: string = DEFAULT_REX, exec: Exec = realExec): Rex {
  const json = async <T>(args: string[]): Promise<T> => JSON.parse(await exec(bin, args)) as T;
  const ratioArgs = (ratio?: number) => (ratio === undefined ? [] : ["--ratio", String(ratio)]);
  const listBlocks = async (session: string): Promise<Map<string, BlockInfo> | null> => {
    try {
      const list = await json<BlockList>(["block", "ls", "-s", session, "--json", "--short=false"]);
      return new Map(list.blocks.map((b) => [b.block_id, { windowId: b.window_id, label: b.label ?? "" }]));
    } catch (error) {
      if (isMissingSession(error)) return null;
      throw error;
    }
  };
  const kill = async (session: string): Promise<void> => {
    await exec(bin, ["kill", session]);
  };
  return {
    async openTab({ session, label, cwd, argv }) {
      const created = await json<{ window_id: string; block_ids: string[] }>([
        "window", "new", label, "-s", session, "-c", cwd, "--focus=false", "--shell=none", "--json", "--", ...argv,
      ]);
      const blockId = created.block_ids[0];
      await exec(bin, ["block", "rename", "-s", session, blockId, label]);
      return { windowId: created.window_id, blockId };
    },
    blocks: listBlocks,
    async program(session, blockId) {
      const info = await json<ProcessInfo>(["block", "call", "-s", session, "-b", blockId, "process"]);
      const fg = info.foreground;
      return {
        ...(fg?.name ? { name: fg.name } : {}),
        ...(fg?.cwd ? { cwd: fg.cwd } : {}),
        ...(typeof fg?.pid === "number" ? { pid: fg.pid } : {}),
      };
    },
    capture(session, blockId, unwrap) {
      return exec(bin, ["capture", "-s", session, "-b", blockId, "--trim", ...(unwrap ? ["--unwrap"] : [])]);
    },
    async input(session, blockId) {
      const mode = await json<Partial<InputMode>>(["block", "call", "-s", session, "-b", blockId, "input_mode"]);
      return { echo: mode.echo ?? true, canonical: mode.canonical ?? true };
    },
    async sendText(session, blockId, text) {
      await exec(bin, ["send", "-s", session, "-b", blockId, "--", text]);
    },
    async sendKey(session, blockId, key) {
      await exec(bin, ["send-key", "-s", session, "-b", blockId, key]);
    },
    async closeBlock(session, blockId) {
      await exec(bin, ["block", "close", "-s", session, blockId]);
    },
    async closeIfEmpty(session) {
      const blocks = await listBlocks(session);
      if (blocks === null) return true;
      if (blocks.size > 0) return false;
      await kill(session);
      return true;
    },
    closeSession: kill,
    async focusBlock(session, blockId, windowId) {
      await exec(bin, ["focus", "-s", session, blockId]);
      const apps = (await json<ClientList>(["client", "ls", "--json"])).clients.filter(
        (c) => c.info?.kind === "app" && c.connection_state === "connected",
      );
      if (apps.length === 0) return "no-app";
      let locked = false;
      for (const app of apps) {
        try {
          await exec(bin, ["-C", app.client_id, "do", "session.select", `session_id=${session}`, `window_id=${windowId}`]);
          return "shown";
        } catch (error) {
          if (!(error instanceof Error && /not accepting actions/.test(error.message))) throw error;
          locked = true;
        }
      }
      return locked ? "app-locked" : "no-app";
    },
    async moveBlock(session, blockId, side, anchorId, ratio) {
      await exec(bin, ["move", "-s", session, blockId, side, anchorId, ...ratioArgs(ratio)]);
    },
    async swapBlocks(session, a, b) {
      await exec(bin, ["swap", "-s", session, a, b]);
    },
    async zoomBlock(session, blockId, on) {
      await exec(bin, ["zoom", "-s", session, blockId, on ? "--on" : "--off"]);
    },
    async moveToNewTab(session, blockId, label, cwd) {
      const holder = await json<{ window_id: string; block_ids: string[] }>([
        "window", "new", label, "-s", session, "-c", cwd, "--focus=false", "--json",
      ]);
      const holderId = holder.block_ids[0];
      try {
        await exec(bin, ["move", "-s", session, blockId, "right", holderId]);
      } finally {
        await exec(bin, ["block", "close", "-s", session, holderId]);
      }
      return holder.window_id;
    },
    async moveWindow(windowId, from, to) {
      await exec(bin, ["window", "move", windowId, "-s", from, "--to", to]);
    },
    async openTerminal({ session, cwd, label, argv, anchor }) {
      const command = argv?.length ? ["--", ...argv] : [];
      if (anchor) {
        const created = await json<{ block_ids: string[] }>([
          "split", "-s", session, "-b", anchor.blockId, `--split=${anchor.side}`, "-c", cwd, "--label", label,
          "--focus=false", "--json", ...ratioArgs(anchor.ratio), ...command,
        ]);
        return { blockId: created.block_ids[0], windowId: undefined };
      }
      const created = await json<{ window_id: string; block_ids: string[] }>([
        "window", "new", label, "-s", session, "-c", cwd, "--focus=false", "--json", ...command,
      ]);
      const blockId = created.block_ids[0];
      await exec(bin, ["block", "rename", "-s", session, blockId, label]);
      return { blockId, windowId: created.window_id };
    },
    async sessions() {
      return (await json<SessionList>(["ls", "--json"])).sessions.map((s) => ({ id: s.session_id, label: s.label ?? "" }));
    },
    async newSession({ label, cwd, tab, argv, noShell }) {
      const created = await json<NewSession>([
        "new", label, "-c", cwd, ...(tab === undefined ? [] : ["--window", tab]), ...(noShell ? ["--shell=none"] : []),
        "--json", ...(argv?.length ? ["--", ...argv] : []),
      ]);
      const window = created.initial_windows[0];
      const blockId = window.block_ids[0];
      if (tab !== undefined) await exec(bin, ["block", "rename", "-s", created.session_id, blockId, tab]);
      return { session: created.session_id, windowId: window.window_id, blockId };
    },
  };
}

export function isMissingSession(error: unknown): boolean {
  return error instanceof ExecError && error.exitCode === 3 && /not found/.test(error.message);
}

export async function hasChildren(pid: number | undefined, exec: Exec = realExec): Promise<boolean> {
  if (pid === undefined) return true;
  try {
    return (await exec("/usr/bin/pgrep", ["-P", String(pid)])).trim() !== "";
  } catch (error) {
    if (error instanceof ExecError && error.exitCode === 1) return false;
    return true;
  }
}

export async function processGroup(pid: number, exec: Exec = realExec): Promise<Process[]> {
  const rows = (await exec("/bin/ps", ["-axwwo", "pid=,pgid=,args="])).split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), group: Number(match[2]), args: match[3] }] : [];
  });
  const group = rows.find((row) => row.pid === pid)?.group;
  return rows.filter((row) => row.group === group).map(({ pid, args }) => ({ pid, args }));
}

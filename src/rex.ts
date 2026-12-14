import { ExecError, realExec, type Exec } from "./exec.ts";

export type { Exec } from "./exec.ts";

export const DEFAULT_REX = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
export const FALLBACK_SESSION_LABEL = "relay";

export interface Rex {
  openTab(o: { session: string; label: string; cwd: string; argv: string[] }): Promise<{ windowId: string }>;
  closeTab(session: string, windowId: string): Promise<void>;
  capture(session: string, windowId: string): Promise<string>;
  windowIds(session: string): Promise<Set<string> | null>;
  sessionOf(target: string): Promise<string>;
  ensureSession(label: string, cwd: string): Promise<string>;
}

type WindowList = { session_id: string; windows: Array<{ window_id: string }> };
type SessionList = { sessions: Array<{ session_id: string; label: string }> };

export function realRex(bin: string = DEFAULT_REX, exec: Exec = realExec): Rex {
  const json = async <T>(args: string[]): Promise<T> => JSON.parse(await exec(bin, args)) as T;
  const windows = (target: string) => json<WindowList>(["window", "ls", "-s", target, "--json"]);
  return {
    async openTab({ session, label, cwd, argv }) {
      const created = await json<{ window_id: string }>([
        "window", "new", label, "-s", session, "-c", cwd, "--focus=false", "--shell=none", "--json", "--", ...argv,
      ]);
      return { windowId: created.window_id };
    },
    async closeTab(session, windowId) {
      await exec(bin, ["window", "close", "-s", session, windowId]);
    },
    capture(session, windowId) {
      return exec(bin, ["capture", "-s", session, "-w", windowId, "--trim"]);
    },
    async windowIds(session) {
      try {
        return new Set((await windows(session)).windows.map((w) => w.window_id));
      } catch (error) {
        if (isMissingSession(error)) return null;
        throw error;
      }
    },
    async sessionOf(target) {
      return (await windows(target)).session_id;
    },
    async ensureSession(label, cwd) {
      const found = (await json<SessionList>(["ls", "--json"])).sessions.find((s) => s.label === label);
      if (found) return found.session_id;
      return (await json<{ session_id: string }>(["new", label, "-c", cwd, "--json"])).session_id;
    },
  };
}

export async function relaySession(env: NodeJS.ProcessEnv, rex: Rex, home: string): Promise<string> {
  if (env.REX_BLOCK) return rex.sessionOf(env.REX_BLOCK);
  return rex.ensureSession(FALLBACK_SESSION_LABEL, home);
}

export function isMissingSession(error: unknown): boolean {
  return error instanceof ExecError && error.exitCode === 3 && /not found/.test(error.message);
}

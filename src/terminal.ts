import type { Process, Program, Rex } from "./rex.ts";

export type Target = { session: string; blockId: string };
export type Clock = { now(): number; sleep(ms: number): Promise<void> };
export type Foreground = { program: Program; known: boolean; atPrompt: boolean; claude: boolean };
export type TerminalDeps = { rex: Rex; processGroup(pid: number): Promise<Process[]>; clock: Clock };

const SETTLE_MS = 300;
const POLL_MS = 200;
const CLEAR_WAIT_MS = 2_000;
const PROMPT_HEIGHT = 10;

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu"]);
export const isShell = (program?: string) => !!program && SHELLS.has(program.replace(/^-/, ""));

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const words = (args: string) => args.trim().split(/\s+/);

function isInteractiveShell(args: string): boolean {
  const [shell, ...flags] = words(args);
  return isShell(shell.split("/").at(-1)) && flags.every((flag) => flag.startsWith("-") && !/^-[A-Za-z]*c/.test(flag));
}

const startsClaude = (args: string) =>
  words(args).slice(0, 2).some((word) => /(^|\/)claude$/.test(word) || word.includes("/claude-code/"));

const screenLines = (screen: string) => screen.replace(/\n+$/, "").split("\n");

function newLines(old: string[], lines: string[]): string[] {
  const settled = Math.max(0, old.length - PROMPT_HEIGHT);
  const continuesFrom = (shift: number) => {
    for (let i = shift; i < settled; i++) if (old[i] !== lines[i - shift]) return false;
    return true;
  };
  let shift = 0;
  while (shift < settled && !continuesFrom(shift)) shift++;
  const aligned = settled === 0 || shift < settled;
  const offset = aligned ? shift : 0;
  const changed = lines.findIndex((line, i) => line !== old[offset + i]);
  const added = changed === -1 ? [] : lines.slice(changed);
  if (aligned) return added;
  const known = new Set(old.slice(0, settled).filter((line) => line.trim() !== ""));
  return added.some((line) => known.has(line)) ? [] : added;
}

export function outputSince(before: string, after: string, command: string, limit: number): { text: string; complete: boolean } {
  const added = newLines(screenLines(before), screenLines(after));
  const start = added.findIndex((line) => line.includes(command));
  const output = start === -1 ? added : added.slice(start);
  return { text: output.slice(-limit).join("\n"), complete: start !== -1 && output.length <= limit };
}

export const expandsHistory = (command: string) => /^\^|!(?![\s=]|$)/.test(command);

export function makeTerminal({ rex, processGroup, clock }: TerminalDeps) {
  async function look({ session, blockId }: Target): Promise<Foreground> {
    const program = await rex.program(session, blockId);
    if (program.pid === undefined) return { program, known: false, atPrompt: false, claude: program.name === "claude" };
    const [input, group] = await Promise.all([rex.input(session, blockId), processGroup(program.pid)]);
    const alone = group.length === 1 && isInteractiveShell(group[0].args);
    return {
      program,
      known: program.name !== undefined && group.length > 0,
      atPrompt: isShell(program.name) && !input.echo && !input.canonical && alone,
      claude: program.name === "claude" || group.some((p) => startsClaude(p.args)),
    };
  }

  async function waitForPrompt(target: Target, limitMs: number): Promise<boolean> {
    const deadline = clock.now() + limitMs;
    await clock.sleep(SETTLE_MS);
    while (!(await look(target)).atPrompt) {
      if (clock.now() >= deadline) return false;
      await clock.sleep(POLL_MS);
    }
    return true;
  }

  return {
    look,
    waitForPrompt,
    async clearLine(target: Target): Promise<boolean> {
      await rex.sendKey(target.session, target.blockId, "ctrl+c");
      return waitForPrompt(target, CLEAR_WAIT_MS);
    },
    async type({ session, blockId }: Target, command: string): Promise<void> {
      await rex.sendText(session, blockId, command);
      await rex.sendKey(session, blockId, "enter");
    },
  };
}

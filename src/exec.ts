import { execFile } from "node:child_process";

export type Exec = (bin: string, args: string[]) => Promise<string>;

export class ExecError extends Error {
  readonly exitCode: number | null;

  constructor(message: string, exitCode: number | null) {
    super(message);
    this.exitCode = exitCode;
  }
}

export const realExec: Exec = (bin, args) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const code = typeof error.code === "number" ? error.code : null;
      reject(new ExecError(`${bin} ${args[0] ?? ""} failed: ${(stderr || error.message).trim()}`, code));
    });
  });

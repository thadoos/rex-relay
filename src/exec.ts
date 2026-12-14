import { execFile } from "node:child_process";

export type Exec = (bin: string, args: string[]) => Promise<string>;

export const realExec: Exec = (bin, args) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${bin} ${args[0] ?? ""} failed: ${(stderr || error.message).trim()}`));
      else resolve(stdout);
    });
  });

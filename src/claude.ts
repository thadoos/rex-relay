import { realExec, type Exec } from "./exec.ts";

export type LiveSession = {
  pid: number;
  name?: string;
  kind?: string;
  status?: string;
  state?: string;
  waitingFor?: string;
};

export interface Claude {
  live(): Promise<LiveSession[]>;
}

export function realClaude(bin: string = "claude", exec: Exec = realExec): Claude {
  return {
    async live() {
      return JSON.parse(await exec(bin, ["agents", "--json"])) as LiveSession[];
    },
  };
}

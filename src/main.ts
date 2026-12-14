import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { realClaude } from "./claude.ts";
import { relayHome } from "./paths.ts";
import { realRex, DEFAULT_REX } from "./rex.ts";
import { createRelayServer } from "./server.ts";
import { resolveOnPath } from "./which.ts";

const rex = realRex(process.env.RELAY_REX ?? DEFAULT_REX);
const claudeBin = (() => {
  try {
    return resolveOnPath(process.env.RELAY_CLAUDE ?? "claude", process.env.PATH ?? "");
  } catch {
    return process.env.RELAY_CLAUDE ?? "claude";
  }
})();

const server = createRelayServer({
  rex,
  claude: realClaude(claudeBin),
  relayBlock: process.env.REX_BLOCK,
  home: relayHome(),
  claudeBin,
});

await server.connect(new StdioServerTransport());

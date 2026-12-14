import { homedir } from "node:os";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { realClaude } from "./claude.ts";
import { relayHome } from "./paths.ts";
import { realRex, relaySession, DEFAULT_REX } from "./rex.ts";
import { createRelayServer } from "./server.ts";

const rex = realRex(process.env.RELAY_REX ?? DEFAULT_REX);
const claudeBin = process.env.RELAY_CLAUDE ?? "claude";
const session = await relaySession(process.env, rex, homedir());

const server = createRelayServer({
  rex,
  claude: realClaude(claudeBin),
  session,
  home: relayHome(),
  claudeBin,
});

await server.connect(new StdioServerTransport());

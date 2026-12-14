// Streamable HTTP on loopback, local mode, no auth. The hosted mode with OAuth (spec §9.2)
// replaces openLocal() with a connection resolved from the verified access token.
import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { openLocal } from "./local.js";
import { buildServer } from "./mcp.js";
import { embeddingsFromEnv } from "./embeddings/env.js";

const local = openLocal();
const cf = local.cf;
await embeddingsFromEnv(cf, { db: local.dbPath });
// JSON responses can't carry server-initiated elicitation; items without a space get needs_space instead.
const connection = { ...local.connection, elicitation: false };
const port = Number(process.env.PORT ?? 8787);

createServer(async (req, res) => {
  if (req.url !== "/mcp") { res.writeHead(404).end(); return; }
  // Stateless: a fresh server and transport per request.
  const server = buildServer(cf, () => connection, { sharedSpaces: false });
  // DNS rebinding: a web page must not reach this unauthenticated loopback server under another host name.
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true, enableDnsRebindingProtection: true,
    allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`], allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`] });
  res.on("close", () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
}).listen(port, "127.0.0.1", () => console.error(`Context Federation on http://127.0.0.1:${port}/mcp (local mode, no auth)`));

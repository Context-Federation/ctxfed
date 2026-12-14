// stdio transport, local mode only (spec §5.1: MAY be offered for local development).
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { openLocal } from "./local.js";
import { buildServer } from "./mcp.js";
import { embeddingsFromEnv } from "./embeddings/env.js";

const { cf, connection, dbPath } = openLocal();
await embeddingsFromEnv(cf, { db: dbPath });
await buildServer(cf, () => connection, { sharedSpaces: false }).connect(new StdioServerTransport());

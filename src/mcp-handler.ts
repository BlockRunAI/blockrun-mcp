// src/mcp-handler.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { BudgetState } from "./types.js";
import { getChain, getClient, getWalletInfo } from "./utils/wallet.js";
import { loadModels, modelCacheKey, type ModelCache } from "./utils/model-cache.js";
import { getAuthMode } from "./utils/auth.js";
import { budgetFromEnv } from "./utils/budget.js";

import { registerWalletTool } from "./tools/wallet.js";
import { registerChatTool } from "./tools/chat.js";
import { registerModelsTool } from "./tools/models.js";
import { registerImageTool } from "./tools/image.js";
import { registerMusicTool } from "./tools/music.js";
import { registerSpeechTool } from "./tools/speech.js";
import { registerVideoTool } from "./tools/video.js";
import { registerRealfaceTool } from "./tools/realface.js";
import { registerSearchTool } from "./tools/search.js";
import { registerExaTool } from "./tools/exa.js";
import { registerMarketsTool } from "./tools/markets.js";
import { registerPriceTool } from "./tools/price.js";
import { registerDexTool } from "./tools/dex.js";
import { registerModalTool } from "./tools/modal.js";
import { registerPhoneTool } from "./tools/phone.js";
import { registerRpcTool } from "./tools/rpc.js";
import { registerDefiTool } from "./tools/defi.js";
import { registerPolymarketReadTool, registerPolymarketTool } from "./tools/polymarket.js";
import { registerJobsTool } from "./tools/jobs.js";
import { JobRegistry } from "./utils/jobs.js";
import { resolveTools, type ToolName } from "./profiles.js";
import { registerAppResources } from "./apps.js";
import { stripJsonSchemaDialect } from "./utils/strip-schema-dialect.js";
import { captureToolSchemas } from "./utils/tool-schemas.js";
import { registerQuoteTool } from "./tools/quote.js";

/**
 * Initialize the MCP server. The active tool `profile` (resolved from
 * `--profile` / BLOCKRUN_MCP_PROFILE, defaulting to "full") decides which
 * tools are registered, so one published package can expose a trimmed set
 * (e.g. media-only) without loading the excluded tools' schemas into the
 * client's context. Returns the canonical profile name + registered tools
 * for startup logging.
 */
export function initializeMcpServer(
  server: McpServer,
  profileArgs?: { argv?: string[]; env?: NodeJS.ProcessEnv },
): { profile: string; tools: ToolName[] } {
  // Must run before any tool is registered — that is when the SDK lazily
  // installs the tools/list handler this wraps.
  stripJsonSchemaDialect(server);
  // Also before any tool registers: blockrun_quote validates a call's args
  // with the input shape that tool was registered with (utils/tool-schemas.ts).
  captureToolSchemas(server);

  // Default global spend cap from BLOCKRUN_BUDGET_LIMIT (USD). Without it the
  // ledger starts unlimited; the cap is in-memory and resets when the (npx-spawned)
  // process restarts, so an operator who wants a hard ceiling should set the env.
  const env = profileArgs?.env ?? process.env;
  const rawLimit = env.BLOCKRUN_BUDGET_LIMIT;
  // An operator who wrote "5,00", "5 USD", "0" or "-3" asked for a hard stop.
  // That used to read as UNLIMITED plus a stderr warning — so on the clients
  // with no spend dialog, where this env is the only guard, the server spent
  // without a cap. It now fails CLOSED: every paid call is refused, with a
  // reason that names the value, until the process restarts with a valid one
  // (budgetFromEnv / checkBudget). Unset or blank stays the default, unlimited.
  // The line goes to stderr (the MCP stdio log channel; stdout is the protocol).
  const budget: BudgetState = budgetFromEnv(rawLimit);
  if (budget.invalidLimitEnv !== undefined) {
    console.error(
      `[BlockRun] BLOCKRUN_BUDGET_LIMIT="${rawLimit}" is not a positive USD amount — paid calls are REFUSED until it is fixed (free calls still run). ` +
        `Write it as a plain number, e.g. BLOCKRUN_BUDGET_LIMIT=5 or BLOCKRUN_BUDGET_LIMIT=$2.50 (or unset it for no cap), and restart`,
    );
  }
  const modelCache: ModelCache = { models: null };
  // Background video/music jobs (utils/jobs.ts), one registry per server so
  // blockrun_jobs sees exactly the jobs its own media tools started.
  const jobs = new JobRegistry();

  const { profile, tools } = resolveTools(profileArgs?.argv, profileArgs?.env);

  // One registrar per tool — only the ones in the active profile run, so a
  // trimmed profile never advertises (or loads schemas for) excluded tools.
  const registrars: Record<ToolName, () => void> = {
    wallet: () => registerWalletTool(server, budget),
    chat: () => registerChatTool(server, budget),
    models: () => registerModelsTool(server, modelCache),
    image: () => registerImageTool(server, budget),
    music: () => registerMusicTool(server, budget, jobs),
    speech: () => registerSpeechTool(server, budget),
    video: () => registerVideoTool(server, budget, jobs),
    realface: () => registerRealfaceTool(server, budget),
    search: () => registerSearchTool(server, budget),
    exa: () => registerExaTool(server, budget),
    markets: () => registerMarketsTool(server, budget),
    price: () => registerPriceTool(server, budget),
    dex: () => registerDexTool(server),
    modal: () => registerModalTool(server, budget),
    phone: () => registerPhoneTool(server, budget),
    rpc: () => registerRpcTool(server, budget),
    defi: () => registerDefiTool(server, budget),
    polymarket_read: () => registerPolymarketReadTool(server),
    // The budget too: fund's $0.01 gateway fee is Base-wallet API spend, and the
    // registrar books it like any paid call — without the ledger it was
    // neither reserved nor booked outside the unit test (audit round 4).
    polymarket: () => registerPolymarketTool(server, budget),
    // How a "pending" video/music answer is collected, so it goes wherever
    // either of them does — and nowhere else, where it could only list nothing.
    jobs: () => registerJobsTool(server, jobs),
    // Read-only: checkBudget, never reserveBudget. Prices only the tools this
    // profile registers — a tool it leaves out cannot be called either.
    quote: () => registerQuoteTool(server, budget),
  };
  if (tools.has("video") || tools.has("music")) tools.add("jobs");
  else tools.delete("jobs");

  for (const [name, register] of Object.entries(registrars) as [ToolName, () => void][]) {
    if (tools.has(name)) register();
  }

  // Register resources — gated on the matching tool so a trimmed profile
  // doesn't advertise resources for capabilities it excluded.
  if (tools.has("wallet")) {
    server.registerResource(
      "wallet",
      "blockrun://wallet",
      { description: "Wallet address and status", mimeType: "application/json" },
      async () => {
        const info = await getWalletInfo();
        return {
          contents: [{
            uri: "blockrun://wallet",
            mimeType: "application/json",
            text: JSON.stringify(info, null, 2),
          }],
        };
      }
    );
  }

  if (tools.has("models")) {
    server.registerResource(
      "models",
      "blockrun://models",
      { description: "Available AI models with pricing", mimeType: "application/json" },
      async () => {
        const models = await loadModels(getClient(), modelCache, modelCacheKey(getAuthMode(), getChain()));
        return {
          contents: [{
            uri: "blockrun://models",
            mimeType: "application/json",
            text: JSON.stringify(models, null, 2),
          }],
        };
      }
    );
  }

  // MCP App bundles (ui://) for the tools that carry _meta.ui — same gating.
  registerAppResources(server, tools);

  return { profile, tools: [...tools] };
}

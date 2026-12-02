// Run with: npm test  (tsx --test)
//
// BLOCKRUN_BUDGET_LIMIT is sold as the hard stop on every client — including
// the ones with no spend dialog, where it is the ONLY guard. An operator who
// writes "5,00", "5 USD", "0" or "-3" asked for a cap. Until this revision that
// read as UNLIMITED plus a stderr warning, so the server spent without one.
//
// It now fails CLOSED: the server starts, free calls run, and every paid call
// is refused with a reason that names the value, until the process restarts
// with a valid one. The stderr line says exactly that. An unset or blank env
// is the default (unlimited), not a misconfiguration — no line, no refusal.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { initializeMcpServer } from "../src/mcp-handler.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

// Same fake as apps.test.ts: registration is captured, nothing runs.
function boot(env: NodeJS.ProcessEnv): { lines: string[]; tools: Map<string, Handler> } {
  const tools = new Map<string, Handler>();
  const fake = {
    registerTool(name: string, _cfg: unknown, handler: Handler) { tools.set(name, handler); },
    registerResource() {},
  } as unknown as McpServer;
  const spy = mock.method(console, "error", () => {});
  try {
    initializeMcpServer(fake, { argv: ["--profile", "chat"], env });
    return { lines: spy.mock.calls.map((c) => c.arguments.map(String).join(" ")), tools };
  } finally {
    spy.mock.restore();
  }
}
const init = (env: NodeJS.ProcessEnv): string[] => boot(env).lines;

const budgetLines = (lines: string[]) => lines.filter((l) => l.includes("BLOCKRUN_BUDGET_LIMIT"));

for (const raw of ["5,00", "5 USD", "5$", "0", "-3", "abc", "NaN", "Infinity"]) {
  test(`BLOCKRUN_BUDGET_LIMIT=${JSON.stringify(raw)} says once that paid calls are REFUSED and names the value`, () => {
    const lines = budgetLines(init({ BLOCKRUN_BUDGET_LIMIT: raw }));
    assert.equal(lines.length, 1, `expected exactly one line, got: ${JSON.stringify(lines)}`);
    const line = lines[0];
    assert.match(line, /^\[BlockRun\] /, "startup lines carry the [BlockRun] prefix");
    assert.ok(line.includes(`BLOCKRUN_BUDGET_LIMIT="${raw}"`), `the raw value is quoted back: ${line}`);
    assert.match(line, /paid calls are REFUSED/, "says what the server does about it");
    assert.doesNotMatch(line, /unlimited|\bOFF\b/i, "an unreadable cap is never read as no cap");
    assert.match(line, /BLOCKRUN_BUDGET_LIMIT=5\b/, "shows a correct spelling to copy");
    assert.match(line, /\$2\.50/, "and that a leading $ is accepted");
  });

  test(`BLOCKRUN_BUDGET_LIMIT=${JSON.stringify(raw)} fails closed: the session budget reports paid calls refused, and the session cannot lift it`, async () => {
    const { tools } = boot({ BLOCKRUN_BUDGET_LIMIT: raw });
    const wallet = tools.get("blockrun_wallet")!;
    const check = await wallet({ action: "budget", budget_action: "check" });
    assert.match(check.content[0].text, /PAID CALLS REFUSED/, check.content[0].text);
    assert.ok(check.content[0].text.includes(`BLOCKRUN_BUDGET_LIMIT="${raw}"`));
    // set and clear are the agent's own controls; neither may turn the cap the
    // operator asked for into a cap of the agent's choosing.
    for (const args of [{ budget_action: "clear" }, { budget_action: "set", budget_amount: 1000 }]) {
      const after = await wallet({ action: "budget", ...args });
      assert.match(after.content[0].text, /PAID CALLS REFUSED/, `${JSON.stringify(args)}: ${after.content[0].text}`);
    }
  });
}

for (const raw of ["5", "5.00", "$2.50", "  10 ", "0.001"]) {
  test(`BLOCKRUN_BUDGET_LIMIT=${JSON.stringify(raw)} is a valid cap and stays silent`, () => {
    assert.deepEqual(budgetLines(init({ BLOCKRUN_BUDGET_LIMIT: raw })), []);
  });
}

test("an unset or blank BLOCKRUN_BUDGET_LIMIT is the default, not a misconfiguration — no warning", () => {
  assert.deepEqual(budgetLines(init({})), []);
  assert.deepEqual(budgetLines(init({ BLOCKRUN_BUDGET_LIMIT: "" })), []);
  assert.deepEqual(budgetLines(init({ BLOCKRUN_BUDGET_LIMIT: "   " })), []);
});

test("an unset BLOCKRUN_BUDGET_LIMIT is still unlimited, and refuses nothing", async () => {
  for (const env of [{}, { BLOCKRUN_BUDGET_LIMIT: "" }, { BLOCKRUN_BUDGET_LIMIT: "5" }]) {
    const { tools } = boot(env);
    const check = await tools.get("blockrun_wallet")!({ action: "budget", budget_action: "check" });
    assert.doesNotMatch(check.content[0].text, /REFUSED/, `${JSON.stringify(env)}: ${check.content[0].text}`);
  }
});

test("the warning does not read process.env when an explicit env is passed", () => {
  // initializeMcpServer takes the env it is given; a test (or a host) that
  // passes {} must not be judged on the developer's shell.
  const saved = process.env.BLOCKRUN_BUDGET_LIMIT;
  process.env.BLOCKRUN_BUDGET_LIMIT = "junk";
  try {
    assert.deepEqual(budgetLines(init({})), []);
  } finally {
    if (saved === undefined) delete process.env.BLOCKRUN_BUDGET_LIMIT;
    else process.env.BLOCKRUN_BUDGET_LIMIT = saved;
  }
});

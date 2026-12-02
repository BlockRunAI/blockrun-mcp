// Run with: npm test  (tsx --experimental-test-module-mocks --test)
//
// blockrun_quote reads the wallet's balance without creating a wallet
// (existingWalletAddress). A keychain that could not be READ — locked,
// ACL-denied, timed out — is not a keychain that holds nothing: the funded
// wallet is most likely still in it. The lookup used to swallow that read
// failure as null, and the quote then told the user "No base wallet exists
// yet — blockrun_wallet action:"setup" creates one", i.e. to make a second
// wallet next to the funded one. It must throw, and the quote must say the
// wallet could not be read.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BudgetState } from "../src/types.js";

let readAnswer: { status: "found"; value: string } | { status: "absent" } | { status: "error"; detail: string } = { status: "absent" };
mock.module("../src/utils/keychain.js", {
  namedExports: {
    EVM_KEY_ACCOUNT: "evm-wallet-key",
    SOLANA_KEY_ACCOUNT: "solana-wallet-key",
    getKeychainMode: () => "auto",
    keychainLoad: () => null,
    keychainRead: () => readAnswer,
    persistKey: () => {},
  },
});

const { existingWalletAddress, setChain } = await import("../src/utils/wallet.js");
const { captureToolSchemas } = await import("../src/utils/tool-schemas.js");
const { registerMusicTool } = await import("../src/tools/music.js");
const { registerQuoteTool } = await import("../src/tools/quote.js");

const session = join(homedir(), ".blockrun", ".session");
const solanaSession = join(homedir(), ".blockrun", ".solana-session");

test("no key anywhere: null, and nothing is created", async () => {
  readAnswer = { status: "absent" };
  assert.equal(await existingWalletAddress("base"), null);
  assert.equal(await existingWalletAddress("arc"), null);
  assert.equal(await existingWalletAddress("solana"), null);
  assert.equal(existsSync(session), false);
  assert.equal(existsSync(solanaSession), false);
});

test("a keychain read that FAILED throws on every chain — it is not 'no wallet'", async () => {
  readAnswer = { status: "error", detail: "User interaction is not allowed." };
  await assert.rejects(() => existingWalletAddress("base"), /keychain[\s\S]*User interaction is not allowed/);
  await assert.rejects(() => existingWalletAddress("arc"), /keychain/);
  await assert.rejects(() => existingWalletAddress("solana"), /keychain[\s\S]*User interaction is not allowed/);
  assert.equal(existsSync(session), false, "no wallet minted");
  assert.equal(existsSync(solanaSession), false, "no wallet minted");
});

test("the quote says the wallet could not be read, never 'create one'", async () => {
  readAnswer = { status: "error", detail: "User interaction is not allowed." };
  setChain("base");
  const handlers = new Map<string, (a: Record<string, unknown>, e?: unknown) => Promise<any>>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const server = { registerTool: (n: string, _c: unknown, h: any) => { handlers.set(n, h); }, server: { getClientCapabilities: () => ({}) } } as any;
  captureToolSchemas(server);
  const budget: BudgetState = { limit: null, spent: 0, calls: 0, agents: new Map() };
  registerMusicTool(server, budget);
  // The real address lookup; the balance read must never be reached.
  registerQuoteTool(server, budget, { balance: async () => { throw new Error("balance read without an address"); } });
  const q = await handlers.get("blockrun_quote")!({ tool: "music", args: { prompt: "x" } }, {});
  const note = String(q.structuredContent.balance_note);
  assert.equal(q.structuredContent.balance_usd, null);
  assert.match(note, /Could not read the base wallet/);
  assert.match(note, /User interaction is not allowed/);
  assert.doesNotMatch(note, /No base wallet exists yet|creates one/);
  assert.equal(existsSync(session), false, "no wallet minted");
});

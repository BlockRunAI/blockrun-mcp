import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

test("the wallet withdraws stale funding options until a fresh status arrives", async (t) => {
  const buttons = new Map<string, Button>();
  class Button extends EventTarget {
    disabled = false;
    isConnected = true;
    constructor(label: string) { super(); buttons.set(label, this); }
    click() { if (!this.disabled) this.dispatchEvent(new Event("click")); }
  }
  const actions: string[] = [];
  let resolve!: (value: object) => void;
  const app = {
    ontoolresult: (_result: object) => {},
    getHostCapabilities: () => ({ openLinks: {} }),
    callServerTool: (request: { arguments: { action: string } }) => {
      actions.push(request.arguments.action);
      return new Promise<object>(done => { resolve = done; });
    },
  };
  let visible = false;
  const body = { replaceChildren() {} };
  const subtitle = { textContent: "" };
  t.mock.module(new URL("../apps/shared.ts", import.meta.url).href, { namedExports: {
    bootApp: async () => app, autoSize() {}, copyText() {}, shortAddr() {},
    $: (id: string) => id === "body" ? body : subtitle,
    structured: (result: object) => result, resultText: () => "Switch failed",
    setBusy: (button: Button, busy: boolean) => { button.disabled = busy; },
    el: (tag: string, _attrs: object, label: string) => {
      if (tag === "button") return new Button(label);
      if (tag === "details") {
        visible = true;
        return { remove() { visible = false; } };
      }
      return {};
    },
  } });
  await import("../apps/wallet.js");
  const wallets = { base: { address: "evm", balance: 0 }, solana: { address: "sol", balance: 0 } };
  const status = { ...wallets.base, wallets, activeChain: "base", network: "Base" };
  app.ontoolresult(status);
  assert.equal(visible, true);
  buttons.get("Use Solana")!.click();
  assert.equal(visible, false);
  buttons.get("Refresh")!.click();
  assert.deepEqual(actions, ["chain"]);
  resolve({ isError: true });
  await setImmediate();
  assert.equal(visible, false);
  buttons.get("Refresh")!.click();
  assert.deepEqual(actions, ["chain", "status"]);
  resolve(status);
  await setImmediate();
  assert.equal(visible, true);

  // Host results replace the panel, detaching controls for the previous chain.
  const refresh = buttons.get("Refresh")!;
  refresh.click();
  refresh.isConnected = false;
  app.ontoolresult({ ...wallets.solana, wallets, activeChain: "solana", network: "Solana" });
  resolve(status);
  await setImmediate();
  assert.match(subtitle.textContent, /Paying on Solana/);

  // A delayed return from a fallback or card view must also respect host updates.
  for (const [label, view] of [
    ["Show balances", { isError: true }],
    ["Back to balances", { onramp_url: "https://example.invalid" }],
  ] as const) {
    app.ontoolresult(view);
    const previous = buttons.get(label)!;
    previous.click();
    previous.isConnected = false;
    app.ontoolresult({ ...wallets.solana, wallets, activeChain: "solana", network: "Solana" });
    resolve(status);
    await setImmediate();
    assert.match(subtitle.textContent, /Paying on Solana/, label);
  }
});

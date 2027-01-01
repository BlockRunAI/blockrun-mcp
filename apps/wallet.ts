// apps/wallet.ts — the wallet panel.
//
// Rendered by the host for every blockrun_wallet result. For `status` it
// shows both chains, lets the user switch the active chain, copy an address,
// show a funding QR, and open the card on-ramp — each of which is a
// tools/call on blockrun_wallet through the host.
import QRCode from "qrcode";
import { $, autoSize, bootApp, copyText, el, resultText, setBusy, shortAddr, structured, type ToolResult } from "./shared";
import { fundingOptions, type FundingStatus } from "./wallet-funding";

interface Status extends FundingStatus {
  explorerUrl: string;
  explorerLabel: string;
  isNew?: boolean;
}

// Payment-request URIs, same encoding as src/utils/qr.ts (EIP-681 on Base,
// Solana Pay on Solana) so a wallet app that scans the QR pre-fills USDC.
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const USDC_SOL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const paymentUri = (chain: "base" | "solana", address: string) =>
  chain === "solana"
    ? `solana:${address}?spl-token=${USDC_SOL_MINT}&label=BlockRun`
    : `ethereum:${USDC_BASE}@8453/transfer?address=${address}`;

const app = await bootApp("BlockRun wallet");
autoSize(app);

const subtitle = $("subtitle");
const body = $("body");

app.ontoolresult = (r) => render(r as ToolResult);

async function call(args: Record<string, unknown>): Promise<ToolResult> {
  return (await app.callServerTool({ name: "blockrun_wallet", arguments: args })) as ToolResult;
}

function render(r: ToolResult): void {
  const s = structured<Record<string, unknown>>(r);
  if (!r.isError && s && s.wallets) return renderStatus(s as unknown as Status);
  if (!r.isError && s && typeof s.onramp_url === "string") return renderOnramp(s.onramp_url as string, resultText(r));
  renderFallback(resultText(r), Boolean(r.isError));
}

function balancesButton(label: string): HTMLButtonElement {
  const button = el("button", { class: "small" }, label) as HTMLButtonElement;
  button.addEventListener("click", async () => {
    if (!button.isConnected || button.disabled) return;
    setBusy(button, true, "Loading…");
    try {
      const result = await call({ action: "status" });
      if (button.isConnected) render(result);
    } catch (e) {
      if (button.isConnected) renderFallback(String((e as Error).message ?? e), true);
    } finally {
      setBusy(button, false, label);
    }
  });
  return button;
}

function renderFallback(text: string, isError: boolean): void {
  subtitle.textContent = isError ? "Error" : "";
  const refresh = balancesButton("Show balances");
  body.replaceChildren(el("pre", { class: `fallback${isError ? " err" : ""}` }, text || "(empty result)"), el("div", { class: "row end", style: "margin-top:10px" }, refresh));
}

function renderOnramp(url: string, text: string): void {
  subtitle.textContent = "Card top-up";
  const open = el("button", { class: "primary" }, "Open Coinbase Onramp") as HTMLButtonElement;
  open.addEventListener("click", () => { void app.openLink({ url }); });
  const back = balancesButton("Back to balances");
  body.replaceChildren(
    el("div", { class: "note" }, text),
    el("div", { class: "row end", style: "margin-top:10px" }, back, open),
  );
}

function renderFunding(s: Status): HTMLElement | "" {
  const options = fundingOptions(s, Boolean(app.getHostCapabilities()?.openLinks));
  if (!options.length) return "";

  const message = el("div", { role: "status" });
  const buttons = options.map(({ label, url }) => {
    const button = el("button", { class: "small" }, label) as HTMLButtonElement;
    button.addEventListener("click", async () => {
      if (!button.isConnected) return;
      message.textContent = "";
      setBusy(button, true);
      try {
        const result = await app.openLink({ url });
        if (result.isError) message.textContent = "Link not opened.";
      } catch {
        message.textContent = "Link not opened.";
      } finally {
        setBusy(button, false);
      }
    });
    return button;
  });
  return el("details", { class: "note" },
    el("summary", { style: "cursor:pointer" }, `Swap or bridge to USDC on ${s.network} with Bitpont`),
    el("p", {}, `External site. Review the recipient and fees before signing. Receive native USDC in your own wallet, then send it on ${s.network} to the active address above. Keep gas for the transfer. Use Refresh to check arrival.`),
    el("div", { class: "row" }, ...buttons), message,
  );
}

function renderStatus(s: Status): void {
  subtitle.textContent = `Paying on ${s.network} · self-custody · pay-per-call`;
  const note = el("div", { class: "note", hidden: "" });
  const funding = renderFunding(s);
  const refresh = el("button", { class: "small" }, "Refresh") as HTMLButtonElement;

  // Withdraw the old market before switching. A failed switch can leave the
  // server on either network, so only a new status can restore the offer.
  async function updateStatus(chain?: "base" | "solana") {
    if (!refresh.isConnected || refresh.disabled) return;
    if (funding) funding.remove();
    setBusy(refresh, true, "…");
    try {
      if (chain) {
        const switched = await call({ action: "chain", chain });
        if (switched.isError) throw new Error(resultText(switched));
      }
      const result = await call({ action: "status" });
      if (refresh.isConnected) render(result);
    } catch (e) {
      note.hidden = false;
      note.className = "note err";
      note.textContent = String((e as Error).message ?? e);
    } finally {
      setBusy(refresh, false, "Refresh");
    }
  }
  refresh.addEventListener("click", () => { void updateStatus(); });

  const chainCard = (chain: "base" | "solana") => {
    const w = s.wallets[chain];
    const active = s.activeChain === chain;
    const bal = w.balance;
    const low = bal !== null && bal < 1;
    const useBtn = el("button", { class: "small" }, active ? "Active" : `Use ${chain === "base" ? "Base" : "Solana"}`) as HTMLButtonElement;
    useBtn.disabled = active;
    if (active) useBtn.className = "pill active";
    useBtn.addEventListener("click", async () => {
      if (active || refresh.disabled) return;
      setBusy(useBtn, true, "Switching…");
      try { await updateStatus(chain); }
      finally { setBusy(useBtn, false, chain === "base" ? "Use Base" : "Use Solana"); }
    });

    const copy = el("button", { class: "small" }, "Copy") as HTMLButtonElement;
    copy.addEventListener("click", async () => { copy.textContent = (await copyText(w.address)) ? "Copied" : "Copy failed"; setTimeout(() => (copy.textContent = "Copy"), 1500); });
    const qrBtn = el("button", { class: "small" }, "QR") as HTMLButtonElement;
    const qrHolder = el("div");
    qrBtn.addEventListener("click", async () => {
      if (qrHolder.childElementCount) { qrHolder.replaceChildren(); qrBtn.textContent = "QR"; return; }
      const dataUrl = await QRCode.toDataURL(paymentUri(chain, w.address), { margin: 1, width: 168 });
      qrHolder.replaceChildren(el("img", { class: "qr", src: dataUrl, alt: `${chain} funding QR` }), el("div", { class: "sub", style: "text-align:center;margin-top:6px" }, chain === "solana" ? "Send USDC (SPL) on Solana" : "Send USDC on Base"));
      qrBtn.textContent = "Hide QR";
    });

    return el("div", { class: `chain${active ? " active" : ""}` },
      el("div", { class: "name" }, chain === "base" ? "Base" : "Solana", useBtn),
      el("div", { class: "bal" }, bal === null ? "—" : `$${bal.toFixed(2)}`, el("span", { class: "sub", style: "font-size:12px;font-weight:400" }, " USDC")),
      low ? el("div", { class: "sub", style: "color:var(--warn)" }, "Low balance") : el("div", { class: "sub" }, " "),
      el("div", { class: "row", style: "margin-top:8px" }, el("span", { class: "mono addr", title: w.address }, shortAddr(w.address)), copy, qrBtn),
      qrHolder,
    );
  };

  // Card top-up is Base-only (utils/onramp.ts returns address+QR guidance on
  // Solana, with no link). The primary CTA read "Buy USDC with card" on both
  // chains, so a Solana user clicked it, watched "Minting link…", and landed on
  // a plain-text fallback explaining it is not available. Say what this chain
  // can actually do.
  const onSolana = s.activeChain === "solana";
  const buyLabel = onSolana ? "Fund with USDC (SPL)" : s.activeChain === "arc" ? "Fund with USDC on Arc" : "Buy USDC with card";
  const buy = el("button", { class: "primary" }, buyLabel) as HTMLButtonElement;
  if (onSolana) buy.title = "Card top-up is Base-only — this shows your Solana address and QR to send USDC (SPL) to.";
  buy.addEventListener("click", async () => {
    setBusy(buy, true, s.activeChain === "base" ? "Minting link…" : "Fetching instructions…");
    try { render(await call({ action: "deposit" })); } catch (e) { note.hidden = false; note.className = "note err"; note.textContent = String((e as Error).message ?? e); }
    finally { setBusy(buy, false, buyLabel); }
  });
  const explorer = el("button", { class: "small" }, s.explorerLabel || "Explorer") as HTMLButtonElement;
  explorer.addEventListener("click", () => { void app.openLink({ url: s.explorerUrl }); });

  body.replaceChildren(
    el("div", { class: "chains" }, chainCard("base"), chainCard("solana")),
    s.isNew ? el("div", { class: "note warn" }, "New wallet on the active chain — fund it before paid calls.") : "",
    funding,
    note,
    el("div", { class: "row end", style: "margin-top:10px" }, refresh, explorer, buy),
  );
}

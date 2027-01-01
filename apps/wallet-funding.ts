// Fixed, recipient-free routes. Never build an external URL from tool output.
const routes = {
  base: [
    { label: "Swap Base ETH", url: "https://www.bitpont.com/swap/base/eth/usdc/#swap-workspace" },
    { label: "Bridge Arbitrum USDC", url: "https://www.bitpont.com/bridge/arbitrum/usdc/base/usdc/#bridgeTicket" },
    { label: "Bridge Ethereum USDC", url: "https://www.bitpont.com/bridge/ethereum/usdc/base/usdc/#bridgeTicket" },
    { label: "Bridge Optimism USDC", url: "https://www.bitpont.com/bridge/optimism/usdc/base/usdc/#bridgeTicket" },
    { label: "Bridge Polygon USDC", url: "https://www.bitpont.com/bridge/polygon/usdc/base/usdc/#bridgeTicket" },
    { label: "Bridge Avalanche USDC", url: "https://www.bitpont.com/bridge/avalanche/usdc/base/usdc/#bridgeTicket" },
    { label: "Bridge Solana USDC", url: "https://www.bitpont.com/bridge/solana/usdc/base/usdc/#bridgeTicket" },
    { label: "Bridge Binance-Peg USDC on BNB Smart Chain", url: "https://www.bitpont.com/bridge/evm-56/usdc/base/usdc/#bridgeTicket" },
  ],
  solana: [
    { label: "Swap SOL", url: "https://www.bitpont.com/swap/sol/usdc/#swap-workspace" },
    { label: "Bridge Arbitrum USDC", url: "https://www.bitpont.com/bridge/arbitrum/usdc/solana/usdc/#bridgeTicket" },
    { label: "Bridge Base USDC", url: "https://www.bitpont.com/bridge/base/usdc/solana/usdc/#bridgeTicket" },
    { label: "Bridge Ethereum USDC", url: "https://www.bitpont.com/bridge/ethereum/usdc/solana/usdc/#bridgeTicket" },
    { label: "Bridge Optimism USDC", url: "https://www.bitpont.com/bridge/optimism/usdc/solana/usdc/#bridgeTicket" },
    { label: "Bridge Polygon USDC", url: "https://www.bitpont.com/bridge/polygon/usdc/solana/usdc/#bridgeTicket" },
    { label: "Bridge Avalanche USDC", url: "https://www.bitpont.com/bridge/avalanche/usdc/solana/usdc/#bridgeTicket" },
    { label: "Bridge Binance-Peg USDC on BNB Smart Chain", url: "https://www.bitpont.com/bridge/evm-56/usdc/solana/usdc/#bridgeTicket" },
  ],
} as const;

type Wallet = { address: string; balance: number | null };
export interface FundingStatus extends Wallet {
  activeChain: "base" | "solana" | "arc";
  network: string;
  wallets: { base: Wallet; solana: Wallet };
}

export function fundingOptions(s: FundingStatus, canOpenLinks: boolean) {
  const { activeChain, balance } = s;
  if (!canOpenLinks || (activeChain !== "base" && activeChain !== "solana")) return [];
  if (balance === null || !Number.isFinite(balance) || balance < 0 || balance >= 1) return [];

  // Arc and Base share an address. Check the network and the active card,
  // not just the address, before suggesting where to receive USDC.
  const active = s.wallets[activeChain];
  if (s.network !== (activeChain === "base" ? "Base" : "Solana")) return [];
  if (!s.address || active.address !== s.address || active.balance !== balance) return [];
  return routes[activeChain];
}

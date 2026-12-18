import type { Hold } from "./ledger.js";
import { BASE_MAINNET, BASE_SEPOLIA, SOLANA_DEVNET, SOLANA_MAINNET, configuredRailList, toCaip2 } from "./x402.js";

/**
 * RefundExecutor — pluggable strategy for actually moving USDC back to the
 * payer when a hold is refunded.
 *
 * With no executor configured, refunds are issued as *signed refund claims*:
 * the ledger records the obligation, the record is HMAC-signed, and the
 * merchant settles it out-of-band. That is the right default for a demo and
 * for merchants who batch payouts.
 *
 * Configure a key and refunds become real on-chain USDC transfers, on the same
 * rail and network the customer paid on (a hold paid on Base Sepolia is
 * refunded on Base Sepolia, never on mainnet):
 *   - `REFUND_PRIVATE_KEY`         → Base / Base Sepolia (viem, ERC-20 transfer)
 *   - `SOLANA_REFUND_SECRET_KEY`   → Solana (SPL transfer, base58 or JSON array)
 */
export interface RefundExecutor {
  execute(hold: Hold): Promise<{ txHash: string }>;
}

/** Canonical USDC contract addresses per EVM network (CAIP-2 id; v1 names kept as aliases). */
export const USDC_ADDRESS: Record<string, `0x${string}`> = {
  [BASE_SEPOLIA]: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  [BASE_MAINNET]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  "base-sepolia": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  base: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};

/** Canonical USDC SPL mints per Solana cluster (CAIP-2 id; v1 names kept as aliases). */
export const USDC_MINT: Record<string, string> = {
  [SOLANA_MAINNET]: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  [SOLANA_DEVNET]: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  solana: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "solana-devnet": "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
};

/**
 * The network a refund goes out on: the network the hold was paid on. An
 * executor pinned to another network refuses (the caller falls back to a
 * signed claim) rather than refunding test USDC with real USDC or vice versa.
 */
function refundNetwork(hold: Hold, pinned: string | undefined): string {
  let paid: string;
  try {
    paid = toCaip2(hold.network);
  } catch {
    throw new Error(`Hold ${hold.id} has no known payment network (${hold.network}); issuing a signed claim instead.`);
  }
  if (pinned && toCaip2(pinned) !== paid) {
    throw new Error(`Refund executor is set to ${toCaip2(pinned)} but hold ${hold.id} was paid on ${paid}.`);
  }
  return paid;
}

const ERC20_TRANSFER_ABI = [
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

/** USDC has 6 decimals on both rails, so one conversion serves both. */
function atomicUsdc(amountUsd: number): bigint {
  return BigInt(Math.round(amountUsd * 1e6));
}

export interface UsdcRefundExecutorOptions {
  /** Hex private key of the merchant refund wallet. */
  privateKey: `0x${string}`;
  /**
   * Only refund holds paid on this network: `base-sepolia` / `base`, or a
   * CAIP-2 id. Unset, each refund goes out on the network its hold was paid on.
   */
  network?: string;
  /** Override the RPC URL (defaults to viem's public RPC for the chain). */
  rpcUrl?: string;
}

/**
 * EVM refunds: send the held USDC back to the payer with an ERC-20 transfer on
 * Base / Base Sepolia. viem is imported lazily so claim-mode deployments never
 * pay the import cost.
 */
export function createUsdcRefundExecutor(options: UsdcRefundExecutorOptions): RefundExecutor {
  if (options.network && !USDC_ADDRESS[toCaip2(options.network)]) {
    throw new Error(`Unsupported network for USDC refunds: ${options.network}`);
  }

  return {
    async execute(hold: Hold): Promise<{ txHash: string }> {
      const network = refundNetwork(hold, options.network);
      const usdc = USDC_ADDRESS[network];
      if (!usdc) throw new Error(`Unsupported network for USDC refunds: ${network}`);
      const { createWalletClient, http } = await import("viem");
      const { privateKeyToAccount } = await import("viem/accounts");
      const chains = await import("viem/chains");
      const chain = network === BASE_MAINNET ? chains.base : chains.baseSepolia;
      const account = privateKeyToAccount(options.privateKey);
      const client = createWalletClient({ account, chain, transport: http(options.rpcUrl) });
      const txHash = await client.writeContract({
        address: usdc,
        abi: ERC20_TRANSFER_ABI,
        functionName: "transfer",
        args: [hold.payer as `0x${string}`, atomicUsdc(hold.amountUsd)],
      });
      return { txHash };
    },
  };
}

export interface SolanaRefundExecutorOptions {
  /** Merchant refund keypair: base58 secret key, or a JSON array of 64 bytes. */
  secretKey: string;
  /**
   * Only refund holds paid on this cluster: `solana` / `solana-devnet`, or a
   * CAIP-2 id. Unset, each refund goes out on the cluster its hold was paid on.
   */
  network?: string;
  /** RPC endpoint per cluster. Defaults to the public endpoint of the hold's cluster. */
  rpcUrl?: string;
  /** RPC endpoint for Solana Devnet holds, when `rpcUrl` is a mainnet endpoint. */
  devnetRpcUrl?: string;
}

/**
 * Solana refunds: SPL `transferChecked` of USDC from the merchant's associated
 * token account back to the payer's. Creates the payer's ATA if it doesn't
 * exist yet (the merchant pays that rent — a few thousand lamports).
 *
 * `@solana/web3.js` and `@solana/spl-token` are imported lazily for the same
 * reason as viem above.
 */
export function createSolanaUsdcRefundExecutor(options: SolanaRefundExecutorOptions): RefundExecutor {
  if (options.network && !USDC_MINT[toCaip2(options.network)]) {
    throw new Error(`Unsupported Solana cluster for USDC refunds: ${options.network}`);
  }

  return {
    async execute(hold: Hold): Promise<{ txHash: string }> {
      const network = refundNetwork(hold, options.network);
      const mint = USDC_MINT[network];
      if (!mint) throw new Error(`Unsupported Solana cluster for USDC refunds: ${network}`);
      const rpcUrl =
        network === SOLANA_DEVNET
          ? (options.devnetRpcUrl ?? (options.network ? options.rpcUrl : undefined) ?? "https://api.devnet.solana.com")
          : (options.rpcUrl ?? "https://api.mainnet-beta.solana.com");
      const { Connection, Keypair, PublicKey } = await import("@solana/web3.js");
      const { getOrCreateAssociatedTokenAccount, transferChecked } = await import("@solana/spl-token");

      const secret = options.secretKey.trim();
      const payer = secret.startsWith("[")
        ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret) as number[]))
        : Keypair.fromSecretKey(bs58Decode(secret));

      const connection = new Connection(rpcUrl, "confirmed");
      const mintKey = new PublicKey(mint);
      const from = await getOrCreateAssociatedTokenAccount(connection, payer, mintKey, payer.publicKey);
      const to = await getOrCreateAssociatedTokenAccount(connection, payer, mintKey, new PublicKey(hold.payer));

      const signature = await transferChecked(
        connection,
        payer,
        from.address,
        mintKey,
        to.address,
        payer,
        atomicUsdc(hold.amountUsd),
        6,
      );
      return { txHash: signature };
    },
  };
}

/**
 * Routes each refund to the rail the customer paid on. Holds whose rail has no
 * configured executor fall back to signed refund claims.
 */
export function createDualRailRefundExecutor(parts: {
  evm?: RefundExecutor;
  solana?: RefundExecutor;
}): RefundExecutor {
  return {
    async execute(hold: Hold): Promise<{ txHash: string }> {
      const executor = hold.rail === "solana" ? parts.solana : parts.evm;
      if (!executor) {
        throw new Error(
          `No on-chain refund executor configured for the ${hold.rail} rail — issuing a signed claim instead.`,
        );
      }
      return executor.execute(hold);
    },
  };
}

/**
 * Build an executor from the environment, or return undefined for claim mode.
 * Reads `REFUND_PRIVATE_KEY`, `SOLANA_REFUND_SECRET_KEY`, `SOLANA_RPC_URL` and
 * `SOLANA_DEVNET_RPC_URL`. Each executor is pinned to the network the paywall
 * accepts on its rail (`NETWORK` / `SOLANA_NETWORK`, resolved by `./x402.ts`).
 */
export function executorFromEnv(): RefundExecutor | undefined {
  const evmKey = process.env.REFUND_PRIVATE_KEY;
  const solanaKey = process.env.SOLANA_REFUND_SECRET_KEY;
  if (!evmKey && !solanaKey) return undefined;
  const solanaNetwork = configuredRailList().find((r) => r.rail === "solana")?.network;

  return createDualRailRefundExecutor({
    evm: evmKey
      ? createUsdcRefundExecutor({
          privateKey: evmKey as `0x${string}`,
          network: configuredRailList().find((r) => r.rail === "evm")?.network,
        })
      : undefined,
    solana: solanaKey
      ? createSolanaUsdcRefundExecutor({
          secretKey: solanaKey,
          network: solanaNetwork,
          // SOLANA_RPC_URL is a mainnet endpoint in .env.example; Devnet holds
          // use SOLANA_DEVNET_RPC_URL or the public Devnet endpoint.
          rpcUrl: solanaNetwork === SOLANA_DEVNET ? process.env.SOLANA_DEVNET_RPC_URL : process.env.SOLANA_RPC_URL,
        })
      : undefined,
  });
}

/** Minimal base58 decoder — avoids pulling in another dependency for one call. */
function bs58Decode(input: string): Uint8Array {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let num = 0n;
  for (const char of input) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) throw new Error(`Invalid base58 character: ${char}`);
    num = num * 58n + BigInt(index);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.unshift(Number(num % 256n));
    num /= 256n;
  }
  // Leading '1's in base58 encode leading zero bytes.
  for (const char of input) {
    if (char !== "1") break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

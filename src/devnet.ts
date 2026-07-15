/**
 * Devnet snapshot: enumerate Molpha jobs/feeds on-chain, check the agent
 * wallet's SOL/USDC balances and subscription status. Read-only, free.
 */
import * as sdk from "@molpha-oracle/sdk";
import {
  Connection,
  Keypair,
  PublicKey,
} from "@solana/web3.js";
import { readFileSync } from "node:fs";

export const RPC_URL = process.env.SOLANA_RPC ?? "https://api.devnet.solana.com";
export const GATEWAY_URL = process.env.GATEWAY_ENDPOINTS ?? "https://gateway.molpha.io";
export const PROGRAM_ID = new PublicKey(sdk.MOLPHA_PROGRAM_ADDRESS);
// Devnet USDC mint (Circle) — read from the on-chain ProtocolConfig.
export const USDC_MINT = new PublicKey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");

export interface FeedInfo {
  feedAddress: string;
  jobId: string;
  registryVersion: number;
  timestamp: number; // unix seconds, 0 if never updated
  value: string;
  signaturesRequired: number;
  owner?: string;
  decimals?: number;
}

export interface WalletStatus {
  address: string;
  solBalance: number;
  usdcBalance: number;
  subscription: {
    active: boolean;
    planType?: number;
    validUntil?: string;
    jobCount?: number;
  };
}

export interface DevnetSnapshot {
  rpc: string;
  gateway: string;
  programId: string;
  gatewayHealthy: boolean;
  nodeCount: number;
  feeds: FeedInfo[];
  wallet: WalletStatus;
}

export function loadKeypair(path: string): Keypair {
  const raw = JSON.parse(readFileSync(path, "utf-8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function anchorDiscriminators(): Record<string, Buffer> {
  const idl = sdk.MOLPHA_IDL as unknown as {
    accounts: { name: string; discriminator: number[] }[];
  };
  const out: Record<string, Buffer> = {};
  for (const a of idl.accounts ?? []) out[a.name] = Buffer.from(a.discriminator);
  return out;
}

export async function buildSnapshot(keypairPath: string): Promise<DevnetSnapshot> {
  const conn = new Connection(RPC_URL, "confirmed");
  const keypair = loadKeypair(keypairPath);
  const discs = anchorDiscriminators();

  // --- gateway health + node registry (public, unauthenticated) ---
  let gatewayHealthy = false;
  let nodeCount = 0;
  try {
    const health = await fetch(`${GATEWAY_URL}/health`).then((r) => r.json());
    gatewayHealthy = health?.status === "up";
    const nodes = await fetch(`${GATEWAY_URL}/v1/nodes`).then((r) => r.json());
    nodeCount = nodes?.data?.nodes?.length ?? 0;
  } catch {
    /* gateway unreachable — snapshot still useful */
  }

  // --- all program accounts, split by type ---
  const accounts = await conn.getProgramAccounts(PROGRAM_ID, { commitment: "confirmed" });
  const feeds: FeedInfo[] = [];
  const jobs: Record<string, { owner: string; decimals: number }> = {};

  for (const { pubkey, account } of accounts) {
    const d = account.data;
    const d8 = d.subarray(0, 8);
    if (discs.Feed && d8.equals(discs.Feed)) {
      // Feed: disc(8) job_id[32] registry_version u32 canonical_timestamp i64
      //       value[32] signers_bitmap[32] signatures_required u8 last_updated_slot u64 bump
      let o = 8;
      const jobId = d.subarray(o, o + 32).toString("hex"); o += 32;
      const registryVersion = d.readUInt32LE(o); o += 4;
      const timestamp = Number(d.readBigInt64LE(o)); o += 8;
      const value = BigInt("0x" + d.subarray(o, o + 32).toString("hex")).toString(); o += 32;
      o += 32; // signers bitmap
      const signaturesRequired = d.readUInt8(o);
      feeds.push({ feedAddress: pubkey.toString(), jobId, registryVersion, timestamp, value, signaturesRequired });
    } else if (discs.Job && d8.equals(discs.Job)) {
      // Job: disc(8) job_id[32] owner[32] api_config_hash[32] decimals u8 ...
      let o = 8;
      const jobId = d.subarray(o, o + 32).toString("hex"); o += 32;
      const owner = new PublicKey(d.subarray(o, o + 32)).toString(); o += 32;
      o += 32; // api config hash
      const decimals = d.readUInt8(o);
      jobs[jobId] = { owner, decimals };
    }
  }
  for (const f of feeds) {
    const j = jobs[f.jobId];
    if (j) { f.owner = j.owner; f.decimals = j.decimals; }
  }
  feeds.sort((a, b) => b.timestamp - a.timestamp);

  // --- wallet: SOL, USDC, subscription ---
  const solBalance = (await conn.getBalance(keypair.publicKey)) / 1e9;
  let usdcBalance = 0;
  try {
    const parsed = await conn.getParsedTokenAccountsByOwner(keypair.publicKey, { mint: USDC_MINT });
    usdcBalance = parsed.value.reduce(
      (sum, a) => sum + (a.account.data.parsed?.info?.tokenAmount?.uiAmount ?? 0),
      0,
    );
  } catch { /* no ATA yet */ }

  let subscription: WalletStatus["subscription"] = { active: false };
  try {
    const client = sdk.MolphaSolanaClient.create({
      connection: conn,
      keypair,
      wallet: keypair,
      signer: keypair,
    } as never);
    const sub = await client.readSubscription();
    if (sub) {
      subscription = {
        active: sub.validUntil > BigInt(Math.floor(Date.now() / 1000)),
        planType: Number(sub.planType),
        validUntil: new Date(Number(sub.validUntil) * 1000).toISOString(),
        jobCount: sub.jobCount,
      };
    }
  } catch { /* no subscription account */ }

  return {
    rpc: RPC_URL,
    gateway: GATEWAY_URL,
    programId: PROGRAM_ID.toString(),
    gatewayHealthy,
    nodeCount,
    feeds,
    wallet: {
      address: keypair.publicKey.toString(),
      solBalance,
      usdcBalance,
      subscription,
    },
  };
}

export function renderSnapshot(s: DevnetSnapshot): string {
  const lines: string[] = [];
  lines.push(`RPC: ${s.rpc}`);
  lines.push(`Gateway: ${s.gateway} (healthy: ${s.gatewayHealthy}, oracle nodes: ${s.nodeCount})`);
  lines.push(`Program: ${s.programId}`);
  lines.push(`Agent wallet: ${s.wallet.address}`);
  lines.push(`  SOL: ${s.wallet.solBalance}  |  devnet USDC: ${s.wallet.usdcBalance}`);
  lines.push(
    `  Subscription: ${s.wallet.subscription.active
      ? `ACTIVE (plan ${s.wallet.subscription.planType}, until ${s.wallet.subscription.validUntil}, jobs used: ${s.wallet.subscription.jobCount})`
      : "none"}`,
  );
  lines.push("");
  lines.push(`Live feeds on devnet: ${s.feeds.length} total, most recently updated first:`);
  for (const f of s.feeds.slice(0, 12)) {
    const when = f.timestamp > 0 ? new Date(f.timestamp * 1000).toISOString() : "never updated";
    lines.push(
      `  jobId=0x${f.jobId}  value=${f.value}  updated=${when}  sigs=${f.signaturesRequired}  owner=${f.owner ?? "?"}  feed=${f.feedAddress}`,
    );
  }
  return lines.join("\n");
}

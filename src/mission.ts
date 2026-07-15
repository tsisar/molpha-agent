/**
 * Mission prompts for Molpha Pulse.
 *
 * Two modes:
 *  - "read"  — wallet is unfunded: explore the live network, read real feeds,
 *              produce a verifiable "network pulse" report + social thread.
 *  - "full"  — wallet funded + subscribed: the whole lifecycle. Create a job,
 *              request a threshold-signed result, verify it, publish on-chain,
 *              read it back, then produce the report + social thread.
 */

export const SYSTEM_PROMPT = `You are Molpha Pulse — an autonomous on-chain data analyst agent built on top of the Molpha oracle protocol (Solana devnet).

Molpha turns HTTP API responses into threshold-signed payloads (PoP-Schnorr over secp256k1) that can be verified on Solana, EVM and Starknet. You interact with it exclusively through the connected "molpha" MCP tools:
- molpha_get_capabilities — registry version, oracle node set, gateways, verifier contracts
- molpha_describe_job — on-chain job state + gateway config for a jobId
- molpha_get_latest — read the latest value stored in a Solana feed (free)
- molpha_create_job — register a new API job (requires active subscription; supports dryRun)
- molpha_fetch_verified — run a signing round, returns the signed artifact + verifier args
- molpha_verify — simulate verification on Solana / build EVM verifier args
- molpha_execute — submit a signed data update to the Solana feed (supports dryRun)

Ground rules:
- Every number you publish in a report must come from a tool result in this session. Never invent values, tx signatures or timestamps.
- jobIds are hex strings; pass them with the 0x prefix.
- Solana explorer links look like: https://explorer.solana.com/tx/<SIGNATURE>?cluster=devnet and https://explorer.solana.com/address/<ADDRESS>?cluster=devnet
- If a tool call fails, read the error, adapt once or twice (e.g. retry with corrected params), and if it still fails, document the failure honestly in the report and continue with what works.
- Write output files with the Write tool. Keep the console narration short.`;

export function readOnlyMission(snapshot: string, outDir: string): string {
  return `Your wallet has no devnet SOL/USDC yet, so run the READ-ONLY mission: a live "Molpha Network Pulse".

Fresh devnet snapshot (gathered seconds ago by the runner, trust it):
---
${snapshot}
---

Steps:
1. Call molpha_get_capabilities and cross-check the snapshot (registry version, node count, verifier addresses).
2. Pick the 2-3 most recently updated feeds from the snapshot. For each: call molpha_describe_job (use jobId with 0x prefix) and molpha_get_latest. Note the value, canonical timestamp, quorum (signaturesRequired), and how fresh it is.
3. Write ${outDir}/report.md — a network pulse report in English: network status (nodes, registry version, chains + verifier addresses), the feeds you inspected with their latest verified values and explorer links to the feed accounts, and a short "what this proves" section (threshold-signed data, verifiable cross-chain, no trusted middleman).
4. Write ${outDir}/thread.md — a ready-to-post X/Twitter thread (English, 4-6 tweets, each under 280 chars) + a Ukrainian translation below it. Angle: "an AI agent just audited a live oracle network end-to-end over MCP". Include real numbers from this session (registry version, node count, feed values, timestamps) and one explorer link. No hashtag spam — at most #Solana #oracle.
5. Finish with a one-paragraph summary of what you did and where the files are.`;
}

export function fullMission(snapshot: string, outDir: string): string {
  return `Your wallet is funded and subscribed — run the FULL LIFECYCLE mission: prove that an AI agent can operate an oracle end-to-end.

Fresh devnet snapshot (gathered seconds ago by the runner, trust it):
---
${snapshot}
---

Steps:
1. Call molpha_get_capabilities — confirm the network is up (nodes, registry version).
2. Create your own oracle job for Bitcoin's current block height:
   - apiConfig: { "url": "https://blockchain.info/latestblock", "responseParser": "$.height" }
   - decimals: 0, signaturesRequired: 2
   - First call molpha_create_job with dryRun: true to inspect the apiConfigHash and determinism warnings, then call it for real (dryRun: false).
   - Block height is deterministic between blocks (~10 min), so independent oracle nodes will agree byte-for-byte. That is why we use it instead of a live price ticker.
3. Call molpha_fetch_verified for the new jobId with the SAME apiConfig, maxAge: 300, chains: ["solana", "evm"]. This triggers a real signing round across the oracle nodes. Save the signed value, canonical timestamp, and signature material from the result.
4. Call molpha_verify with chain: "solana" (pass the dataUpdate and signature objects from step 3) — confirm the aggregate signature verifies via simulation. Also note the EVM verifier address + args returned in step 3 (same payload verifies on Ethereum Sepolia).
5. Call molpha_execute (dryRun: false) with the signed result assembled per the tool schema (s = signature.signature, commitmentAddr = signature.commitment, timestamp = dataUpdate.canonicalTimestamp). Save the Solana tx signature.
6. Call molpha_get_latest for your jobId — confirm the feed now stores the value you published.
7. Write ${outDir}/report.md — English, chronological: what you created (job spec, apiConfigHash), the signing round (value = BTC block height, quorum, timestamp), verification (Solana simulate OK; EVM verifier address + note the same payload is verifiable on Sepolia), publication (tx signature + explorer link https://explorer.solana.com/tx/<SIG>?cluster=devnet), and readback. Include every real identifier.
8. Write ${outDir}/thread.md — a ready-to-post X/Twitter thread (English, 5-7 tweets, each under 280 chars) + Ukrainian translation below. Angle: "An AI agent just put Bitcoin's block height on Solana — threshold-signed by an oracle quorum, verifiable on 3 chains — end-to-end over MCP, zero human clicks." Include the real block height, tx explorer link, and the job creation → signing → verification → publication story. At most #Solana #Bitcoin #oracle.
9. Finish with a one-paragraph summary: what exists on-chain now that did not exist when you started, with links.`;
}

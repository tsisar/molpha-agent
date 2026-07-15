/**
 * An AI agent that doesn't ask you to trust it.
 *
 * Ask it for the ETH price and it won't just answer — it brings back a
 * threshold-signed artifact from a quorum of independent oracle nodes,
 * publishes it on Solana, and hands you the verifier arguments for EVM and
 * Starknet. The agent is just the adapter; the quorum is the source of truth.
 *
 * Run: npm start   (auth = your local Claude login, nothing to configure)
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { resolve } from "node:path";

const MCP_SERVER = process.env.MOLPHA_MCP_SERVER ?? resolve("../molpha-mcp/dist/src/server.js");
const KEYPAIR = process.env.OWNER_KEYPAIR ?? resolve(".wallets/agent-keypair.json");

const PROMPT = `Bring me the current ETH/USD price as verifiable data — not your word for it, a proof.

1. molpha_create_job with apiConfig { "url": "https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd", "responseParser": "$.ethereum.usd", "valueTransform": "multiply:100" }, decimals 2, signaturesRequired 2 — nodes sign the price scaled to an integer (cents), decimals tell consumers how to read it back. If the job already exists on-chain, just continue with its jobId. If the gateway rejects valueTransform, drop it and use decimals 0 instead.
2. molpha_fetch_verified for that jobId with the SAME apiConfig, maxAge 60, chains ["solana", "evm", "starknet"]. This makes independent oracle nodes fetch the price themselves and co-sign one aggregate Schnorr signature. If they fail to agree (live prices move), retry once.
3. molpha_verify with chain "solana" — prove the aggregate signature checks out.
4. molpha_execute — publish the signed update to the Solana devnet feed, then molpha_get_latest to read it back from chain.
5. Finish with a TRUST RECEIPT in this exact spirit:
   - ETH/USD price and its canonical timestamp
   - who signed it (quorum, signers bitmap) and the aggregate signature
   - Solana: tx link https://explorer.solana.com/tx/<SIG>?cluster=devnet + the value read back from the feed
   - EVM Sepolia and Starknet Sepolia: verifier contract addresses and the call arguments, so anyone can re-verify the same artifact there
   - one closing line: why nobody — including you — needs to be trusted for this number.

Every number in the receipt must come from a tool result in this session.`;

for await (const message of query({
  prompt: PROMPT,
  options: {
    mcpServers: {
      molpha: {
        command: "node",
        args: [MCP_SERVER],
        env: {
          SIGNER_BACKEND: "memory",
          OWNER_KEYPAIR: KEYPAIR,
          SOLANA_RPC: "https://api.devnet.solana.com",
          GATEWAY_ENDPOINTS: "https://gateway.molpha.io",
        },
      },
    },
    allowedTools: ["mcp__molpha__*"],
    permissionMode: "bypassPermissions",
    settingSources: [],
    maxTurns: 25,
  },
})) {
  if (message.type === "assistant") {
    for (const block of message.message.content) {
      if (block.type === "text" && block.text.trim()) console.log(block.text.trim(), "\n");
      if (block.type === "tool_use") console.log(`⚙️  ${block.name}`);
    }
  }
  if (message.type === "result") {
    console.log(message.subtype === "success" ? `\n✅ ${message.num_turns} turns` : `\n❌ ${message.subtype}`);
  }
}

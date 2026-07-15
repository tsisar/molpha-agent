/**
 * Molpha Pulse — autonomous demo agent on top of molpha-mcp.
 *
 * The runner:
 *   1. builds a read-only devnet snapshot (feeds, balances, subscription),
 *   2. picks the mission (read-only vs full lifecycle) based on funding,
 *   3. hands the mission to a Claude agent with the molpha MCP server attached,
 *   4. streams progress and saves the agent's report + social thread to out/.
 *
 * Usage:
 *   npm start                 # auto-detect mission from wallet state
 *   npm start -- --read-only  # force the read-only mission
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSnapshot, renderSnapshot, GATEWAY_URL, RPC_URL } from "./devnet.js";
import { SYSTEM_PROMPT, fullMission, readOnlyMission } from "./mission.js";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");

const KEYPAIR_PATH =
  process.env.OWNER_KEYPAIR ?? resolve(projectRoot, ".wallets/agent-keypair.json");
const MCP_SERVER_PATH =
  process.env.MOLPHA_MCP_SERVER ??
  resolve(projectRoot, "../molpha-mcp/dist/src/server.js");
const OUT_DIR = resolve(projectRoot, "out");

const SUBSCRIPTION_PRICE_USDC = 20;

function log(tag: string, msg: string) {
  console.log(`\x1b[36m[${tag}]\x1b[0m ${msg}`);
}

async function main() {
  if (!process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    log(
      "auth",
      "No ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN set — relying on local Claude Code login (works on a machine where `claude` is signed in).",
    );
  }
  if (!existsSync(MCP_SERVER_PATH)) {
    console.error(
      `molpha-mcp server not found at ${MCP_SERVER_PATH}.\n` +
        "Clone https://github.com/Molpha/molpha-mcp next to this repo and run `npm ci && npm run build` there.",
    );
    process.exit(1);
  }
  mkdirSync(OUT_DIR, { recursive: true });

  log("pulse", "Building devnet snapshot (read-only, free)...");
  const snapshot = await buildSnapshot(KEYPAIR_PATH);
  const rendered = renderSnapshot(snapshot);
  console.log(rendered + "\n");

  const forceReadOnly = process.argv.includes("--read-only");
  const funded =
    snapshot.wallet.solBalance >= 0.05 &&
    (snapshot.wallet.subscription.active ||
      snapshot.wallet.usdcBalance >= SUBSCRIPTION_PRICE_USDC);

  let mode: "read" | "full" = !forceReadOnly && funded ? "full" : "read";

  if (mode === "full" && !snapshot.wallet.subscription.active) {
    log("pulse", `No active subscription; bootstrapping Basic plan (${SUBSCRIPTION_PRICE_USDC} devnet USDC) via molpha provision CLI...`);
    const { execSync } = await import("node:child_process");
    try {
      const out = execSync(
        "npm run provision --silent -- subscribe --plan Basic --max-price-usdc 20000000",
        {
          cwd: resolve(dirname(MCP_SERVER_PATH), "../.."),
          env: {
            ...process.env,
            SIGNER_BACKEND: "memory",
            OWNER_KEYPAIR: KEYPAIR_PATH,
            SOLANA_RPC: RPC_URL,
            GATEWAY_ENDPOINTS: GATEWAY_URL,
          },
          encoding: "utf-8",
          timeout: 120_000,
        },
      );
      log("provision", out.trim().slice(0, 400));
    } catch (e) {
      log("provision", `subscription bootstrap failed: ${(e as Error).message.slice(0, 300)}`);
      log("pulse", "Falling back to the read-only mission.");
      mode = "read";
    }
  }

  const mission =
    mode === "full" ? fullMission(rendered, OUT_DIR) : readOnlyMission(rendered, OUT_DIR);
  log("pulse", `Mission: ${mode === "full" ? "FULL LIFECYCLE (writes on devnet)" : "READ-ONLY network pulse"}`);

  const started = Date.now();
  for await (const message of query({
    prompt: mission,
    options: {
      model: "claude-opus-4-8",
      maxTurns: 50,
      permissionMode: "bypassPermissions",
      settingSources: [],
      cwd: projectRoot,
      systemPrompt: SYSTEM_PROMPT,
      allowedTools: ["Write", "Read", "mcp__molpha__*"],
      mcpServers: {
        molpha: {
          command: "node",
          args: [MCP_SERVER_PATH],
          env: {
            SIGNER_BACKEND: "memory",
            OWNER_KEYPAIR: KEYPAIR_PATH,
            SOLANA_RPC: RPC_URL,
            GATEWAY_ENDPOINTS: GATEWAY_URL,
            MOLPHA_EVM_NETWORKS: "evm-sepolia",
            MOLPHA_STARKNET_NETWORKS: "starknet-sepolia",
            MOLPHA_MAX_JOBS_PER_DAY: "10",
            MOLPHA_MAX_EXECUTES_PER_DAY: "100",
            MOLPHA_DRY_RUN: "false",
          },
        },
      },
    },
  })) {
    if (message.type === "system" && message.subtype === "init") {
      const mcp = (message as unknown as { mcp_servers?: { name: string; status: string }[] }).mcp_servers;
      log("init", `session started, MCP: ${mcp?.map((s) => `${s.name}=${s.status}`).join(", ") ?? "?"}`);
    } else if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "text" && block.text.trim()) {
          console.log(`\x1b[90m${block.text.trim()}\x1b[0m`);
        } else if (block.type === "tool_use") {
          log("tool", `${block.name} ${JSON.stringify(block.input).slice(0, 160)}`);
        }
      }
    } else if (message.type === "result") {
      const dur = ((Date.now() - started) / 1000).toFixed(0);
      if (message.subtype === "success") {
        console.log(`\n${message.result}\n`);
        log("done", `mission complete in ${dur}s, ${message.num_turns} turns, cost $${message.total_cost_usd?.toFixed(4) ?? "?"}`);
        log("done", `outputs: ${OUT_DIR}/report.md, ${OUT_DIR}/thread.md`);
      } else {
        log("fail", `mission ended: ${message.subtype} after ${dur}s (session ${message.session_id})`);
      }
    }
  }
}

main().catch((e) => {
  console.error("[fatal]", e);
  process.exit(1);
});

# Molpha Pulse

Autonomous AI agent demo built on top of [molpha-mcp](https://github.com/Molpha/molpha-mcp): a Claude agent that
discovers the Molpha oracle network on Solana devnet, reads live threshold-signed feeds, and — when its wallet is
funded — runs the **entire oracle lifecycle by itself**: register a job → trigger a signing round across the oracle
quorum → verify the aggregate signature → publish the update on Solana → read it back. It finishes by writing a report
and a ready-to-post X/Twitter thread backed by real on-chain evidence.

```
┌─────────────┐   MCP (stdio)   ┌────────────┐   HTTPS    ┌──────────────┐
│ Claude agent│ ──────────────► │ molpha-mcp │ ─────────► │ gateway +    │
│ (this repo) │  7 typed tools  │  server    │            │ oracle nodes │
└─────────────┘                 └─────┬──────┘            └──────┬───────┘
                                      │ Solana devnet            │ threshold
                                      ▼                          ▼ signature
                              jobs / feeds / subs         signed DataUpdate
```

## Why this demo

- **The pitch in one line:** an AI agent that publishes only *provable* data — every number in its social post is
  threshold-signed and verifiable on Solana, EVM and Starknet.
- It exercises all 7 MCP tools end-to-end, exactly the workflow a third-party agent developer would build.
- Zero human clicks between "go" and an on-chain transaction.

## Prerequisites

1. Node.js ≥ 20.
2. `molpha-mcp` cloned as a sibling directory and built (`npm ci && npm run build`).
3. Claude auth for the Agent SDK: `export ANTHROPIC_API_KEY=...`, or run `claude setup-token` once and
   `export CLAUDE_CODE_OAUTH_TOKEN=...`.
4. A devnet keypair at `.wallets/agent-keypair.json` (`solana-keygen new -o .wallets/agent-keypair.json`).

For the **full lifecycle** mission the wallet also needs:

- ≥ 0.05 devnet SOL (fees + rent): `solana airdrop 2 <ADDR> -u devnet` or https://faucet.solana.com
- 20 devnet USDC for the Basic subscription: https://faucet.circle.com (USDC → Solana Devnet)

Unfunded wallets automatically get the **read-only** mission (network pulse over live feeds) — still a real multi-tool
agent run.

## Run

```bash
npm install
npm run snapshot     # free read-only look at the network + wallet state
npm start            # auto-picks the mission based on wallet state
npm start -- --read-only
```

Outputs land in `out/report.md` and `out/thread.md`.

## Run on a local LLM (Qwen, etc.)

`npm run start:local` drives the same missions through any **OpenAI-compatible** endpoint (vLLM, Ollama, LM Studio) with
hand-rolled tool calling — a fully self-hosted stack: local model ⇄ molpha-mcp ⇄ Solana devnet, zero external AI API.

```bash
npm run start:local -- --read-only   # defaults target the homelab LLM gateway
```

| Var                  | Default                            | Note                                                                                                            |
|----------------------|------------------------------------|-----------------------------------------------------------------------------------------------------------------|
| `LOCAL_LLM_BASE_URL` | `http://llm.tsisar.local/local/v1` | LLM gateway (`local` provider → Lemonade); Ollama: `http://host:11434/v1`                                       |
| `LOCAL_LLM_MODEL`    | `Qwen3.6-35B-A3B-GGUF`             | must support OpenAI-style tool calling                                                                          |
| `LOCAL_LLM_API_KEY`  | `local`                            | most local servers ignore it                                                                                    |
| `LEMONADE_URL`       | `http://192.168.88.83:8000/api/v1` | direct Lemonade URL for the explicit model-load call (Lemonade 404s on unloaded models instead of auto-loading) |
| `LOCAL_DNS`          | `192.168.88.10`                    | LAN DNS used to resolve `.local` names when macOS mDNS hijacks them                                             |

Stack quirks handled by the runner: Qwen3 thinking is disabled per-request (
`chat_template_kwargs.enable_thinking=false` — with it on, Qwen3 returns empty content). Lemonade autoloads models on
demand, but not synchronously — a chat request for an unloaded model fails fast (404, or 503 "Loading model" once the
load is under way) while the load runs in the background; the runner polls with backoff until a real chat call succeeds
before proceeding.

## What the agent actually does

| Step                            | MCP tool                                   | On-chain effect          |
|---------------------------------|--------------------------------------------|--------------------------|
| Discover network                | `molpha_get_capabilities`                  | —                        |
| Inspect live feeds              | `molpha_describe_job`, `molpha_get_latest` | —                        |
| Register job (BTC block height) | `molpha_create_job` (dry-run, then real)   | Job account              |
| Signing round across quorum     | `molpha_fetch_verified`                    | — (gateway + nodes)      |
| Verify aggregate signature      | `molpha_verify` (Solana simulate)          | —                        |
| Publish                         | `molpha_execute`                           | Feed account update (tx) |
| Read back                       | `molpha_get_latest`                        | —                        |

The subscription bootstrap (the only USDC-debiting step) intentionally does **not** go through MCP — the runner shells
out to molpha-mcp's `provision` CLI once, mirroring the protocol's own security posture.

## Config (env)

| Var                 | Default                            |
|---------------------|------------------------------------|
| `OWNER_KEYPAIR`     | `.wallets/agent-keypair.json`      |
| `MOLPHA_MCP_SERVER` | `../molpha-mcp/dist/src/server.js` |
| `SOLANA_RPC`        | `https://api.devnet.solana.com`    |
| `GATEWAY_ENDPOINTS` | `https://gateway.molpha.io`        |

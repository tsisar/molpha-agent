# The agent that doesn't ask you to trust it

**Problem #1 of the agent economy: you can't let agents near money while their data can't be verified.** An LLM saying "
ETH is $3,245" is a claim. This demo makes it a proof.

One file, ~80
lines, [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) + [molpha-mcp](https://github.com/Molpha/molpha-mcp).
Ask the agent for the ETH price and it returns a **threshold-signed artifact**: independent oracle nodes fetch the price
themselves, co-sign one aggregate Schnorr signature, the agent publishes it on Solana and hands you ready-made verifier
arguments for EVM and Starknet.

> The agent stops being the source of truth and becomes an adapter.
> The source of truth is the quorum.

```
you ──"what's ETH?"──▶ Claude agent ──MCP──▶ Molpha oracle quorum
                            │                      │ one aggregate signature
                            ▼                      ▼
                      TRUST RECEIPT ◀── verifiable on Solana / EVM / Starknet
```

## Run it

```bash
npm install
npm start        # auth = your local Claude Code login, nothing else to configure
```

That's the whole demo. The agent will:

1. register the price job on-chain (`molpha_create_job`),
2. trigger a signing round across the oracle quorum (`molpha_fetch_verified`),
3. verify the aggregate signature via Solana simulation (`molpha_verify`),
4. publish it to the devnet feed and read it back (`molpha_execute`, `molpha_get_latest`),
5. print a **trust receipt**: price, quorum, signature, Solana tx link, EVM + Starknet verifier args.

## Prerequisites

- Node.js ≥ 20, and [Claude Code](https://claude.com/claude-code) logged in (or `ANTHROPIC_API_KEY` set).
- [molpha-mcp](https://github.com/Molpha/molpha-mcp) cloned next to this repo and built: `npm ci && npm run build`.
- A devnet keypair at `.wallets/agent-keypair.json` with some devnet SOL and a Molpha subscription
  (one-time: 20 devnet USDC from https://faucet.circle.com, then
  `npm run provision -- subscribe --plan Basic --max-price-usdc 20000000` inside molpha-mcp).

| Env                 | Default                            |
|---------------------|------------------------------------|
| `MOLPHA_MCP_SERVER` | `../molpha-mcp/dist/src/server.js` |
| `OWNER_KEYPAIR`     | `.wallets/agent-keypair.json`      |

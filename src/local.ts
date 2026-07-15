/**
 * Molpha Pulse on a LOCAL LLM (Qwen & friends).
 *
 * Same missions as index.ts, but instead of the Claude Agent SDK this runner
 * drives any OpenAI-compatible endpoint (vLLM / Ollama / LM Studio / llama.cpp
 * server) with hand-rolled tool calling, and bridges the molpha-mcp tools via
 * the MCP TypeScript client. Fully self-hosted stack:
 *
 *   local LLM  ⇄  this loop  ⇄  molpha-mcp (stdio)  ⇄  gateway + Solana devnet
 *
 * Usage:
 *   npm run start:local -- --read-only
 *   LOCAL_LLM_MODEL=Qwen3-Coder-30B-A3B-Instruct-GGUF npm run start:local -- --read-only
 *
 * Notes:
 *   - The model must support OpenAI-style tool calling (Qwen2.5/Qwen3 do).
 *   - No API key needed by default (api key defaults to "local").
 *   - Lemonade autoloads on demand but not synchronously: a chat request for
 *     an unloaded model fails fast (404/503) while the load runs in the
 *     background. ensureModelLoaded() polls with backoff until a real chat
 *     call succeeds — see its docstring for the empirical details.
 */
import OpenAI from "openai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { Resolver } from "node:dns/promises";
import { lookup } from "node:dns/promises";
import { resolve, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSnapshot, renderSnapshot, GATEWAY_URL, RPC_URL } from "./devnet.js";
import { SYSTEM_PROMPT, fullMission, readOnlyMission } from "./mission.js";

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");

const BASE_URL = process.env.LOCAL_LLM_BASE_URL ?? "http://llm.tsisar.local/local/v1";
const MODEL = process.env.LOCAL_LLM_MODEL ?? "Qwen3.6-35B-A3B-GGUF";
const API_KEY = process.env.LOCAL_LLM_API_KEY ?? "local";
// Direct Lemonade Server URL — used only for the explicit model-load call;
// the gateway's /local/v1 route proxies chat-shaped requests only.
const LEMONADE_URL = process.env.LEMONADE_URL ?? "http://192.168.88.83:8000/api/v1";
const KEYPAIR_PATH =
  process.env.OWNER_KEYPAIR ?? resolve(projectRoot, ".wallets/agent-keypair.json");
const MCP_SERVER_PATH =
  process.env.MOLPHA_MCP_SERVER ?? resolve(projectRoot, "../molpha-mcp/dist/src/server.js");
const OUT_DIR = resolve(projectRoot, "out");
const MAX_STEPS = 40;

function log(tag: string, msg: string) {
  console.log(`\x1b[35m[${tag}]\x1b[0m ${msg}`);
}

/**
 * macOS routes `.local` lookups to mDNS, so LAN DNS records like
 * llm.tsisar.local never resolve through the system resolver. If the base URL
 * host fails the system lookup, retry via the router DNS (LOCAL_DNS) and swap
 * the resolved IP into the URL.
 */
async function resolveBaseUrl(baseUrl: string): Promise<string> {
  const url = new URL(baseUrl);
  try {
    await lookup(url.hostname);
    return baseUrl; // system resolver handles it
  } catch {
    /* fall through to the LAN resolver */
  }
  const dnsServer = process.env.LOCAL_DNS ?? "192.168.88.10";
  const resolver = new Resolver();
  resolver.setServers([dnsServer]);
  try {
    const [ip] = await resolver.resolve4(url.hostname);
    log("dns", `${url.hostname} → ${ip} (via ${dnsServer}; macOS mDNS bypass)`);
    url.hostname = ip;
    return url.toString().replace(/\/$/, "");
  } catch {
    return baseUrl; // let the OpenAI client surface the original error
  }
}

/** The only non-MCP tool the model gets: writing report files under out/. */
const WRITE_FILE_TOOL: OpenAI.Chat.Completions.ChatCompletionTool = {
  type: "function",
  function: {
    name: "write_file",
    description: `Write a UTF-8 text file. Only paths inside ${OUT_DIR} are allowed.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: `Absolute path, must start with ${OUT_DIR}` },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
};

/**
 * Lemonade DOES auto-load on chat requests, but not synchronously: the
 * request that names an unloaded model triggers the load in the background
 * and fails fast itself — "Not Found" (404) very early, or "Loading model"
 * (503) once the load is under way. `POST /load` is the same story: it
 * returns "success" the moment the load is *accepted*, seconds before the
 * model is actually usable (confirmed empirically — an immediate chat call
 * right after a "success" /load response still 503s for a beefier model).
 * So the only reliable signal is a chat call that actually succeeds — poll
 * with one, backing off, until it does.
 */
async function ensureModelLoaded(): Promise<void> {
  try {
    await fetch(`${LEMONADE_URL}/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model_name: MODEL }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    log("llm", `${LEMONADE_URL}/load unreachable — relying on chat-triggered autoload instead`);
  }

  const deadline = Date.now() + 5 * 60_000;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt++;
    try {
      await fetch(`${LEMONADE_URL}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
        signal: AbortSignal.timeout(20_000),
      }).then(async (res) => {
        if (!res.ok) throw new Error(`http ${res.status}`);
        await res.json();
      });
      log("llm", `${MODEL} ready after ${attempt} check(s)`);
      return;
    } catch {
      const wait = Math.min(2000 * attempt, 10_000);
      log("llm", `${MODEL} still loading (check ${attempt}) — retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  log("llm", `${MODEL} did not confirm ready within 5 minutes — proceeding anyway`);
}

/**
 * One chat call with the local-stack quirks baked in: Qwen3 thinking disabled
 * (it returns empty content with it on — lesson from the Homa assistant), and
 * a load-and-wait retry when the backend reports the model as not ready yet
 * (404 "Not Found" early in the load, 503 "Loading model" once it's under way).
 */
async function chat(
  llm: OpenAI,
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  tools?: OpenAI.Chat.Completions.ChatCompletionTool[],
  maxTokens?: number,
): Promise<OpenAI.Chat.Completions.ChatCompletionMessage> {
  const body = {
    model: MODEL,
    messages,
    ...(tools?.length ? { tools, tool_choice: "auto" as const } : {}),
    ...(maxTokens ? { max_tokens: maxTokens } : {}),
    // Extra field passed through to the backend (llama.cpp jinja template).
    chat_template_kwargs: { enable_thinking: false },
  } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;
  try {
    const completion = await llm.chat.completions.create(body);
    return completion.choices[0].message;
  } catch (e) {
    const msg = (e as Error).message ?? "";
    if (msg.includes("Not Found") || msg.includes("404") || msg.includes("503") || msg.includes("Loading model")) {
      log("llm", "backend not ready for this model yet — waiting for it to finish loading");
      await ensureModelLoaded();
      const completion = await llm.chat.completions.create(body);
      return completion.choices[0].message;
    }
    throw e;
  }
}

function writeFileGuarded(path: string, content: string): string {
  const full = normalize(resolve(path));
  if (!full.startsWith(OUT_DIR)) {
    return `ERROR: refused — ${full} is outside ${OUT_DIR}`;
  }
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf-8");
  return `written: ${full} (${content.length} chars)`;
}

async function main() {
  if (!existsSync(MCP_SERVER_PATH)) {
    console.error(`molpha-mcp server not found at ${MCP_SERVER_PATH} — build it first.`);
    process.exit(1);
  }
  mkdirSync(OUT_DIR, { recursive: true });

  // --- make sure the model is loaded, then ping with a 1-token chat ---
  const baseUrl = await resolveBaseUrl(BASE_URL);
  const llm = new OpenAI({ baseURL: baseUrl, apiKey: API_KEY, timeout: 300_000 });
  await ensureModelLoaded();
  try {
    await chat(llm, [{ role: "user", content: "ping" }], undefined, 1);
    log("llm", `endpoint ${baseUrl} is up, model ${MODEL} answers`);
  } catch (e) {
    console.error(
      `Cannot reach the local LLM at ${baseUrl}: ${(e as Error).message}\n` +
        "Set LOCAL_LLM_BASE_URL / LOCAL_LLM_MODEL and make sure the host is up (Lemonade: check LEMONADE_URL, model pulled).",
    );
    process.exit(1);
  }

  // --- connect molpha-mcp over stdio ---
  const mcp = new Client({ name: "molpha-pulse-local", version: "0.1.0" });
  await mcp.connect(
    new StdioClientTransport({
      command: "node",
      args: [MCP_SERVER_PATH],
      env: {
        ...process.env as Record<string, string>,
        SIGNER_BACKEND: "memory",
        OWNER_KEYPAIR: KEYPAIR_PATH,
        SOLANA_RPC: RPC_URL,
        GATEWAY_ENDPOINTS: GATEWAY_URL,
        MOLPHA_DRY_RUN: "false",
      },
    }),
  );
  const { tools: mcpTools } = await mcp.listTools();
  log("mcp", `molpha-mcp connected: ${mcpTools.map((t) => t.name).join(", ")}`);

  const tools: OpenAI.Chat.Completions.ChatCompletionTool[] = [
    ...mcpTools.map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: (t.inputSchema as Record<string, unknown>) ?? { type: "object", properties: {} },
      },
    })),
    WRITE_FILE_TOOL,
  ];

  // --- pick the mission ---
  log("pulse", "Building devnet snapshot...");
  const snapshot = await buildSnapshot(KEYPAIR_PATH);
  const rendered = renderSnapshot(snapshot);
  console.log(rendered + "\n");

  const forceReadOnly = process.argv.includes("--read-only");
  const funded =
    snapshot.wallet.solBalance >= 0.05 && snapshot.wallet.subscription.active;
  const mode: "read" | "full" = !forceReadOnly && funded ? "full" : "read";
  const mission = mode === "full" ? fullMission(rendered, OUT_DIR) : readOnlyMission(rendered, OUT_DIR);
  log("pulse", `Mission: ${mode === "full" ? "FULL LIFECYCLE" : "READ-ONLY"} on ${MODEL} @ ${BASE_URL}`);
  if (mode === "full" && !snapshot.wallet.subscription.active) {
    log("pulse", "note: no active subscription — run the Claude runner once or `npm run provision` in molpha-mcp first");
  }

  // --- agent loop ---
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: mission },
  ];

  for (let step = 0; step < MAX_STEPS; step++) {
    const msg = await chat(llm, messages, tools);
    messages.push(msg);

    if (msg.content?.trim()) console.log(`\x1b[90m${msg.content.trim()}\x1b[0m`);

    if (!msg.tool_calls?.length) {
      log("done", `mission finished after ${step + 1} steps`);
      break;
    }

    for (const call of msg.tool_calls) {
      if (call.type !== "function") continue;
      const name = call.function.name;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || "{}");
      } catch {
        messages.push({ role: "tool", tool_call_id: call.id, content: "ERROR: invalid JSON arguments" });
        continue;
      }
      log("tool", `${name} ${JSON.stringify(args).slice(0, 140)}`);

      let result: string;
      try {
        if (name === "write_file") {
          result = writeFileGuarded(String(args.path ?? ""), String(args.content ?? ""));
        } else {
          const res = await mcp.callTool({ name, arguments: args });
          result = (res.content as { type: string; text?: string }[])
            .map((c) => (c.type === "text" ? c.text ?? "" : `[${c.type}]`))
            .join("\n");
          if (res.isError) result = `TOOL ERROR: ${result}`;
        }
      } catch (e) {
        result = `TOOL ERROR: ${(e as Error).message}`;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: result.slice(0, 20_000) });
    }
  }

  await mcp.close();
  log("done", `outputs (if the mission wrote them): ${OUT_DIR}/report.md, ${OUT_DIR}/thread.md`);
}

main().catch((e) => {
  console.error("[fatal]", e);
  process.exit(1);
});

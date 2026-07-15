import { buildSnapshot, renderSnapshot } from "../src/devnet.js";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const keypair = process.env.OWNER_KEYPAIR ?? resolve(root, ".wallets/agent-keypair.json");
console.log(renderSnapshot(await buildSnapshot(keypair)));

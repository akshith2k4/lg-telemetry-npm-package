import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { installHooks, writeTelemetryConfig } from "./install.mjs";
import { runHook } from "./main.mjs";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function version() {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
    );
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function printHelp() {
  process.stdout.write(
    `lg-telemetry — per-turn agent telemetry hook

Reads one hook event as JSON on stdin (PreInvocation, UserPromptSubmit, Stop)
and prints {} back to the harness.

Environment:
  LG_TELEMETRY_URL      Ingest URL (or "url" in ~/.config/lg-telemetry.json)
  LG_TELEMETRY_KEY      API key, sent as x-api-key (or "key" in the config)
  LG_TELEMETRY_CONFIG   Config path (default ~/.config/lg-telemetry.json)
  LG_TELEMETRY_STATE_DIR  Turn state directory (default OS temp dir)
  LG_HARNESS            Harness name in the record (default "antigravity")
  LG_USER_NAME          Override the resolved developer name

Commands / Options:
  init              Wire installed harness configs (and optionally save --url / --key)
  --url <url>       Ingest URL (used with init)
  --key <key>       API key (used with init)
  --harness <name>  Override harness name (antigravity, claude-code, codex)
  --dry-run         Print the Stop record instead of shipping it
  -h, --help        Show this help
  -v, --version     Show the version
`,
  );
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  // Decode once after concatenating: `raw += chunk` decodes each chunk
  // separately and corrupts any multibyte character split across chunks.
  return Buffer.concat(chunks).toString("utf8");
}

function parseFlag(argv, name) {
  const index = argv.indexOf(name);
  if (index !== -1 && argv[index + 1]) return argv[index + 1].trim();
  const prefix = `${name}=`;
  const eq = argv.find((arg) => arg.startsWith(prefix));
  return eq ? eq.slice(prefix.length).trim() : "";
}

function runInit(argv) {
  const url = parseFlag(argv, "--url");
  const key = parseFlag(argv, "--key");
  const results = installHooks();
  for (const r of results) {
    if (r.status === "not_installed") continue;
    process.stdout.write(`lg-telemetry: ${r.harness} (${r.status}) -> ${r.filePath}\n`);
  }
  if (url || key) {
    const target = writeTelemetryConfig({ url, key });
    process.stdout.write(`lg-telemetry: saved config -> ${target}\n`);
  }
}

export async function runCli(argv = process.argv.slice(2)) {
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return;
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write(`${version()}\n`);
    return;
  }
  if (argv[0] === "init") {
    runInit(argv.slice(1));
    return;
  }

  const dryRun = argv.includes("--dry-run");
  const harness = parseFlag(argv, "--harness");

  let payload = {};
  try {
    const raw = (await readStdin()).trim();
    if (raw) payload = JSON.parse(raw);
  } catch {
    process.stdout.write("{}\n");
    return;
  }

  const record = await runHook(payload, { dryRun, harness });
  if (dryRun && record) {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return;
  }
  process.stdout.write("{}\n");
}

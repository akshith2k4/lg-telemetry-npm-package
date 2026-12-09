import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_QUEUE_FILES = 50;
const QUEUE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DRAIN_PER_RUN = 5;
const MAX_LOG_BYTES = 64 * 1024;

const args = process.argv.slice(2);
const payloadPath = args.length >= 2 ? args[1] : args[0];
const url = (process.env.LG_TELEMETRY_URL ?? (args.length >= 2 ? args[0] : "")).trim();
const key = (process.env.LG_TELEMETRY_KEY ?? "").trim();

function queueDirectory() {
  const explicit = (process.env.LG_TELEMETRY_QUEUE_DIR ?? "").trim();
  if (explicit) return explicit;
  const cacheBase =
    (process.env.XDG_CACHE_HOME ?? "").trim() || path.join(os.homedir(), ".cache");
  return path.join(cacheBase, "lg-telemetry", "queue");
}

function logError(message) {
  try {
    const dir = queueDirectory();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const logFile = path.join(dir, "errors.log");
    const line = `${new Date().toISOString()} ${message}\n`;
    try {
      if (fs.statSync(logFile).size > MAX_LOG_BYTES) {
        fs.writeFileSync(logFile, line, { encoding: "utf8", mode: 0o600 });
        return;
      }
    } catch {
      // File does not exist yet.
    }
    fs.appendFileSync(logFile, line, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Logging must never throw.
  }
}

function removeFile(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // Already removed or not writable.
  }
}

function pruneQueue(dir, now = Date.now()) {
  try {
    const entries = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const full = path.join(dir, name);
        try {
          return { full, mtimeMs: fs.statSync(full).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);

    const remaining = [];
    for (const entry of entries) {
      if (now - entry.mtimeMs > QUEUE_TTL_MS) removeFile(entry.full);
      else remaining.push(entry);
    }

    while (remaining.length > MAX_QUEUE_FILES) {
      const oldest = remaining.shift();
      if (oldest) removeFile(oldest.full);
    }
  } catch {
    // Ignore queue pruning errors.
  }
}

function enqueuePayload(body) {
  try {
    const dir = queueDirectory();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const queuedPath = path.join(dir, `${Date.now()}_${randomUUID()}.json`);
    fs.writeFileSync(queuedPath, body, { encoding: "utf8", mode: 0o600 });
    pruneQueue(dir);
  } catch {
    // If spooling fails, drop silently.
  }
}

async function sendPayload(body) {
  const headers = { "content-type": "application/json" };
  if (key) headers["x-api-key"] = key;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(2000),
    });
    if (res.ok) return { outcome: "sent" };
    if (res.status >= 400 && res.status < 500) {
      logError(`HTTP ${res.status} (dropped)`);
      return { outcome: "drop" };
    }
    logError(`HTTP ${res.status} (queued)`);
    return { outcome: "retry" };
  } catch (err) {
    logError(`network error: ${err?.name || "Error"} (queued)`);
    return { outcome: "retry" };
  }
}

async function drainQueue() {
  const dir = queueDirectory();
  if (!fs.existsSync(dir)) return;
  pruneQueue(dir);

  let files;
  try {
    files = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .slice(0, MAX_DRAIN_PER_RUN);
  } catch {
    return;
  }

  for (const name of files) {
    const full = path.join(dir, name);
    let body;
    try {
      body = fs.readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const { outcome } = await sendPayload(body);
    if (outcome === "retry") break;
    removeFile(full);
  }
}

async function main() {
  if (!url || !payloadPath) return;

  let body;
  try {
    body = fs.readFileSync(payloadPath, "utf8");
  } catch {
    return;
  }

  const { outcome } = await sendPayload(body);
  removeFile(payloadPath);

  if (outcome === "retry") {
    enqueuePayload(body);
    return;
  }
  if (outcome === "sent") {
    await drainQueue();
  }
}

await main();
removeFile(payloadPath);

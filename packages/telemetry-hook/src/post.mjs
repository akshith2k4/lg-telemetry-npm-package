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
// Empty env var must not shadow the legacy URL argv: `??` only falls back
// on null/undefined, so LG_TELEMETRY_URL="" silently dropped argv-posted
// payloads.
const url =
  (process.env.LG_TELEMETRY_URL ?? "").trim() ||
  (args.length >= 2 ? args[0].trim() : "");
// Honour the documented alias too: the legacy argv path (post.mjs <url> <payload>)
// gets no key from ship.mjs, so reading only LG_TELEMETRY_KEY would send none.
const key = (
  process.env.LG_TELEMETRY_KEY ??
  process.env.LG_TELEMETRY_API_KEY ??
  ""
).trim();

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

const CLAIM_RECLAIM_MS = 60_000;

function reclaimStaleClaims(dir, now = Date.now()) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const marker = name.indexOf(".claim-");
    if (marker === -1) continue;
    const full = path.join(dir, name);
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
    } catch {
      continue;
    }
    if (now - mtimeMs <= CLAIM_RECLAIM_MS) continue;
    // A poster claimed this file (atomic rename) and died before finishing.
    // Put it back under its queue name unless that slot is occupied again.
    const original = path.join(dir, name.slice(0, marker));
    try {
      if (!fs.existsSync(original)) fs.renameSync(full, original);
      else fs.unlinkSync(full);
    } catch {
      // Another poster reclaimed it first; nothing to do.
    }
  }
}

function pruneQueue(dir, now = Date.now()) {
  reclaimStaleClaims(dir, now);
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
    const eventId = JSON.parse(body)?.event_id;
    if (typeof eventId === "string" && eventId) headers["x-event-id"] = eventId;
  } catch {
    // Legacy/opaque payloads carry no event id; ship them as before.
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body,
      // 10s, not 2s: the poster is detached so this cannot block the hook,
      // and a 2s abort routinely fired after the server had already stored
      // the record, causing a queued redelivery to be counted twice.
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return { outcome: "sent" };
    // 408/429 are transient (timeout / rate limited): queue for redelivery
    // instead of dropping the turn permanently.
    if (res.status === 408 || res.status === 429 || res.status >= 500) {
      logError(`HTTP ${res.status} (queued)`);
      return { outcome: "retry" };
    }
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
    // Claim by atomic rename before sending. Two posters draining at once
    // (one per recent Stop) previously both read and sent the same queued
    // file before either unlinked it, delivering the turn twice. Only the
    // poster that wins the rename sends it; the loser moves on.
    const claimed = `${full}.claim-${process.pid}-${randomUUID()}`;
    try {
      fs.renameSync(full, claimed);
    } catch {
      continue;
    }
    try {
      fs.utimesSync(claimed, new Date(), new Date());
    } catch {
      // Freshness is only for stale-claim reclaim; ignore failures.
    }
    let body;
    try {
      body = fs.readFileSync(claimed, "utf8");
    } catch {
      removeFile(claimed);
      continue;
    }
    const { outcome } = await sendPayload(body);
    removeFile(claimed);
    if (outcome === "retry") {
      enqueuePayload(body);
      break;
    }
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

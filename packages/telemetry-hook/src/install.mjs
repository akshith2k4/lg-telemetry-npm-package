import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { configPath } from "./config.mjs";

function readJsonObject(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, data: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "not a JSON object" };
    }
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, reason: "invalid JSON" };
  }
}

function writeJsonObject(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function hasLgTelemetryCommand(entries) {
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    if (typeof entry.command === "string" && entry.command.includes("lg-telemetry")) {
      return true;
    }
    if (Array.isArray(entry.hooks)) {
      return entry.hooks.some(
        (hook) => typeof hook?.command === "string" && hook.command.includes("lg-telemetry"),
      );
    }
    return false;
  });
}

function wireAntigravity(homeDir) {
  const geminiDir = path.join(homeDir, ".gemini");
  if (!fs.existsSync(geminiDir)) return { harness: "antigravity", status: "not_installed" };

  const filePath = path.join(geminiDir, "config", "hooks.json");
  const existing = readJsonObject(filePath);
  if (!existing.ok) return { harness: "antigravity", status: "skipped", filePath, reason: existing.reason };

  const data = existing.data;
  const existingKey = data["lg-telemetry"];
  const current =
    existingKey && typeof existingKey === "object" && !Array.isArray(existingKey)
      ? existingKey
      : {};
  const hasPre = hasLgTelemetryCommand(current.PreInvocation);
  const hasStop = hasLgTelemetryCommand(current.Stop);

  if (hasPre && hasStop) {
    return { harness: "antigravity", status: "unchanged", filePath };
  }

  // Merge per-event instead of replacing the whole key, and append within an
  // event instead of overwriting it, so anything the user put under
  // "lg-telemetry" (other events, their own PreInvocation/Stop commands)
  // survives init — same behaviour as the Claude/Codex wiring below.
  if (!hasPre) {
    const pre = Array.isArray(current.PreInvocation) ? current.PreInvocation : [];
    pre.push({ type: "command", command: "lg-telemetry", timeout: 5 });
    current.PreInvocation = pre;
  }
  if (!hasStop) {
    const stop = Array.isArray(current.Stop) ? current.Stop : [];
    stop.push({ type: "command", command: "lg-telemetry", timeout: 5 });
    current.Stop = stop;
  }
  data["lg-telemetry"] = current;
  writeJsonObject(filePath, data);
  return { harness: "antigravity", status: "updated", filePath };
}

function wireNestedHooks({ harness, dirName, fileName, command, timeout }, homeDir) {
  const baseDir = path.join(homeDir, dirName);
  if (!fs.existsSync(baseDir)) return { harness, status: "not_installed" };

  const filePath = path.join(baseDir, fileName);
  const existing = readJsonObject(filePath);
  if (!existing.ok) return { harness, status: "skipped", filePath, reason: existing.reason };

  const data = existing.data;
  if (!data.hooks || typeof data.hooks !== "object" || Array.isArray(data.hooks)) {
    data.hooks = {};
  }

  let changed = false;
  for (const eventName of ["UserPromptSubmit", "Stop"]) {
    const list = Array.isArray(data.hooks[eventName]) ? data.hooks[eventName] : [];
    if (!hasLgTelemetryCommand(list)) {
      const hookEntry = timeout
        ? { type: "command", command, timeout }
        : { type: "command", command };
      list.push({ hooks: [hookEntry] });
      data.hooks[eventName] = list;
      changed = true;
    }
  }

  if (!changed) return { harness, status: "unchanged", filePath };
  writeJsonObject(filePath, data);
  return { harness, status: "updated", filePath };
}

/**
 * Wire `lg-telemetry` into any installed harness configs (Antigravity, Claude Code, Codex).
 * Existing hooks and settings are preserved; invalid JSON files are skipped safely.
 */
export function installHooks(homeDir = os.homedir()) {
  return [
    wireAntigravity(homeDir),
    wireNestedHooks(
      {
        harness: "claude-code",
        dirName: ".claude",
        fileName: "settings.json",
        command: "lg-telemetry --harness claude-code",
      },
      homeDir,
    ),
    wireNestedHooks(
      {
        harness: "codex",
        dirName: ".codex",
        fileName: "hooks.json",
        command: "lg-telemetry --harness codex",
        timeout: 5,
      },
      homeDir,
    ),
  ];
}

/** Write `{ url, key }` to the lg-telemetry config file with 0600 permissions. */
export function writeTelemetryConfig({ url = "", key = "" } = {}) {
  const target = configPath();
  const existing = readJsonObject(target);
  const data = existing.ok ? existing.data : {};
  if (url) data.url = url;
  if (key) data.key = key;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(target, 0o600);
  } catch {
    // Best-effort on platforms without POSIX chmod.
  }
  return target;
}


import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Config file location. Defaults to ~/.config/lg-telemetry.json (XDG-aware)
 * and can be overridden with LG_TELEMETRY_CONFIG.
 */
export function configPath() {
  const explicit = (process.env.LG_TELEMETRY_CONFIG ?? "").trim();
  if (explicit) return explicit;
  const base =
    (process.env.XDG_CONFIG_HOME ?? "").trim() || path.join(os.homedir(), ".config");
  return path.join(base, "lg-telemetry.json");
}

/**
 * Read { "url": "...", "key": "..." } without ever making telemetry fatal.
 * Missing or malformed config simply means "no target configured".
 */
export function loadConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    return {
      url: typeof parsed?.url === "string" ? parsed.url : "",
      key: typeof parsed?.key === "string" ? parsed.key : "",
    };
  } catch {
    return { url: "", key: "" };
  }
}

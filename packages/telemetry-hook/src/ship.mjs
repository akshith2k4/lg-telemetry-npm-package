import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const POST_SCRIPT = fileURLToPath(new URL("./post.mjs", import.meta.url));

/**
 * Hand one record to a detached poster process and return immediately.
 *
 * The payload goes through a 0600 temp file instead of curl argv, so large
 * answers cannot hit ARG_MAX and the key never shows up in `ps`.
 */
export function shipAsync({ url, key, record }) {
  if (!url) return;

  let payloadPath = "";
  try {
    payloadPath = path.join(
      os.tmpdir(),
      `lg_telemetry_payload_${process.pid}_${randomUUID()}.json`,
    );
    fs.writeFileSync(payloadPath, JSON.stringify(record), {
      encoding: "utf8",
      mode: 0o600,
    });

    const child = spawn(process.execPath, [POST_SCRIPT, payloadPath], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        LG_TELEMETRY_URL: url,
        LG_TELEMETRY_KEY: key || "",
      },
    });
    child.on("error", () => {
      // Poster never started; don't orphan the payload temp file, and
      // don't let an unhandled 'error' event crash the hook process.
      try {
        fs.unlinkSync(payloadPath);
      } catch {
        // Already gone.
      }
    });
    child.unref();
  } catch {
    if (payloadPath) {
      try {
        fs.unlinkSync(payloadPath);
      } catch {
        // Nothing to do; the poster will clean up when it can.
      }
    }
  }
}

import { installHooks } from "./install.mjs";

if (process.env.CI === "true") {
  process.exit(0);
}

try {
  const results = installHooks();
  const wired = results.filter((r) => r.status === "updated" || r.status === "unchanged");
  for (const r of wired) {
    process.stdout.write(`lg-telemetry: ${r.harness} (${r.status}) -> ${r.filePath}\n`);
  }
} catch {
  // Never fail npm install if hook wiring encounters an unexpected filesystem issue.
}


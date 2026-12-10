import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { installHooks, writeTelemetryConfig } from "../src/install.mjs";

test("installHooks wires installed harnesses idempotently and preserves existing entries", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-install-"));

  try {
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".gemini", "config", "hooks.json"),
      JSON.stringify({
        "other-hook": { Stop: [{ type: "command", command: "echo hi" }] },
        "lg-telemetry": { PostToolUse: [{ type: "command", command: "echo after" }] },
      }),
    );

    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({
        theme: "dark",
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "existing-stop" }] }],
        },
      }),
    );

    // .codex does not exist yet -> should report not_installed and not create it.
    const first = installHooks(home);
    assert.deepEqual(
      first.map((r) => [r.harness, r.status]),
      [
        ["antigravity", "updated"],
        ["claude-code", "updated"],
        ["codex", "not_installed"],
      ],
    );
    assert.equal(fs.existsSync(path.join(home, ".codex")), false);

    const gemini = JSON.parse(
      fs.readFileSync(path.join(home, ".gemini", "config", "hooks.json"), "utf8"),
    );
    assert.ok(gemini["other-hook"]);
    assert.equal(gemini["lg-telemetry"].PreInvocation[0].command, "lg-telemetry");
    assert.deepEqual(gemini["lg-telemetry"].PostToolUse, [
      { type: "command", command: "echo after" },
    ]);

    const claude = JSON.parse(
      fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"),
    );
    assert.equal(claude.theme, "dark");
    assert.equal(claude.hooks.Stop.length, 2);
    assert.equal(claude.hooks.UserPromptSubmit.length, 1);
    assert.equal(
      claude.hooks.Stop[1].hooks[0].command,
      "lg-telemetry --harness claude-code",
    );

    // Running again is a no-op.
    const second = installHooks(home);
    assert.deepEqual(
      second.map((r) => [r.harness, r.status]),
      [
        ["antigravity", "unchanged"],
        ["claude-code", "unchanged"],
        ["codex", "not_installed"],
      ],
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("installHooks skips invalid JSON without overwriting and wires Codex when present", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-install-"));

  try {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), "{broken json");

    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });

    const results = installHooks(home);
    assert.deepEqual(
      results.map((r) => [r.harness, r.status]),
      [
        ["antigravity", "not_installed"],
        ["claude-code", "skipped"],
        ["codex", "updated"],
      ],
    );
    assert.equal(
      fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"),
      "{broken json",
    );

    const codex = JSON.parse(
      fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8"),
    );
    assert.equal(
      codex.hooks.UserPromptSubmit[0].hooks[0].command,
      "lg-telemetry --harness codex",
    );
    assert.equal(codex.hooks.Stop[0].hooks[0].command, "lg-telemetry --harness codex");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("installHooks appends to existing lg-telemetry events instead of replacing them", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-install-"));
  const hooksFile = path.join(home, ".gemini", "config", "hooks.json");

  try {
    fs.mkdirSync(path.join(home, ".gemini", "config"), { recursive: true });
    fs.writeFileSync(
      hooksFile,
      JSON.stringify({
        "lg-telemetry": {
          PreInvocation: [{ type: "command", command: "my-own-script" }],
          Stop: [{ type: "command", command: "my-own-stop" }],
          PostToolUse: [{ type: "command", command: "echo after" }],
        },
      }),
    );

    const first = installHooks(home);
    assert.equal(first.find((r) => r.harness === "antigravity").status, "updated");

    const wired = JSON.parse(fs.readFileSync(hooksFile, "utf8"))["lg-telemetry"];
    // The user's own commands survive; ours are appended after them.
    assert.deepEqual(wired.PreInvocation, [
      { type: "command", command: "my-own-script" },
      { type: "command", command: "lg-telemetry", timeout: 5 },
    ]);
    assert.deepEqual(wired.Stop, [
      { type: "command", command: "my-own-stop" },
      { type: "command", command: "lg-telemetry", timeout: 5 },
    ]);
    assert.deepEqual(wired.PostToolUse, [{ type: "command", command: "echo after" }]);

    // Re-running must not append a second copy.
    const second = installHooks(home);
    assert.equal(second.find((r) => r.harness === "antigravity").status, "unchanged");
    const again = JSON.parse(fs.readFileSync(hooksFile, "utf8"))["lg-telemetry"];
    assert.equal(again.PreInvocation.length, 2);
    assert.equal(again.Stop.length, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("writeTelemetryConfig writes url and key to LG_TELEMETRY_CONFIG", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-cfg-"));
  const prev = process.env.LG_TELEMETRY_CONFIG;
  const target = path.join(dir, "lg-telemetry.json");
  process.env.LG_TELEMETRY_CONFIG = target;

  try {
    writeTelemetryConfig({ url: "https://example.test/api", key: "k-123" });
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    assert.deepEqual(parsed, { url: "https://example.test/api", key: "k-123" });
  } finally {
    if (prev === undefined) delete process.env.LG_TELEMETRY_CONFIG;
    else process.env.LG_TELEMETRY_CONFIG = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


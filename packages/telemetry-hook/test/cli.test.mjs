import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/lg-telemetry.mjs", import.meta.url));
const PACKAGE = fileURLToPath(new URL("../package.json", import.meta.url));

function run(input, env = {}, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: {
        ...process.env,
        LG_TELEMETRY_URL: "",
        LG_TELEMETRY_CONFIG: "/does/not/exist.json",
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test("hook mode prints exactly {} for unknown and malformed input", async () => {
  const unknown = await run(JSON.stringify({ hookEventName: "SomethingElse" }));
  assert.equal(unknown.code, 0);
  assert.equal(unknown.stdout.trim(), "{}");

  const malformed = await run("not-json");
  assert.equal(malformed.code, 0);
  assert.equal(malformed.stdout.trim(), "{}");
});

test("hook mode prints {} for PreInvocation and writes state", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-cli-"));
  try {
    const result = await run(
      JSON.stringify({
        hookEventName: "PreInvocation",
        conversationId: "cli-pre",
        transcriptPath: path.join(dir, "transcript.jsonl"),
      }),
      { LG_TELEMETRY_STATE_DIR: dir },
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), "{}");
    assert.equal(fs.existsSync(path.join(dir, "lg_telemetry_turn_cli-pre.json")), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--dry-run prints the Stop record and does not ship it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-cli-"));
  try {
    const transcript = path.join(dir, "transcript.jsonl");
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        input_tokens: 5,
        output_tokens: 1,
        model: "m",
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: "hi",
      })}\n`,
    );

    const result = await run(
      JSON.stringify({
        hookEventName: "Stop",
        conversationId: "cli-stop",
        transcriptPath: transcript,
        cwd: dir,
        lastUserInput: "hello",
      }),
      {
        LG_TELEMETRY_STATE_DIR: dir,
        LG_USER_NAME: "cli-tester",
        LG_HARNESS: "cli-harness",
      },
      ["--dry-run"],
    );

    assert.equal(result.code, 0);
    const record = JSON.parse(result.stdout);
    assert.equal(record.user, "cli-tester");
    assert.equal(record.harness, "cli-harness");
    assert.equal(record.prompt_preview, "hello");
    assert.equal(record.assistant_response, "hi");
    assert.equal(record.wall_time_ms, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("--version matches package.json", async () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE, "utf8"));
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "--version"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout }));
  });
  assert.equal(result.code, 0);
  assert.equal(result.stdout.trim(), pkg.version);
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runHook, statePathFor } from "../src/main.mjs";

const ENV_KEYS = [
  "LG_TELEMETRY_STATE_DIR",
  "LG_USER_NAME",
  "LG_TELEMETRY_URL",
  "LG_TELEMETRY_KEY",
  "LG_HARNESS",
];

function withEnv(values) {
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  };
}

test("PreInvocation records the offset and Stop consumes it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-hook-"));
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({ input_tokens: 10, output_tokens: 2, model: "old" })}\n`,
  );

  const restore = withEnv({
    LG_TELEMETRY_STATE_DIR: dir,
    LG_USER_NAME: "tester",
    LG_TELEMETRY_URL: "",
    LG_HARNESS: "test-harness",
  });

  try {
    const base = {
      conversationId: "conv-1",
      transcriptPath: transcript,
      cwd: path.join(dir, "repo"),
    };

    assert.equal(await runHook({ ...base, hookEventName: "PreInvocation" }), null);
    const state = JSON.parse(fs.readFileSync(statePathFor("conv-1"), "utf8"));
    assert.equal(state.start_line, 1);
    assert.ok(state.turn_start > 0);

    fs.appendFileSync(
      transcript,
      [
        JSON.stringify({
          input_tokens: 20,
          output_tokens: 3,
          model: "m2",
          tool_calls: [
            { name: "read_file", args: { path: "/repo/skills/plan/SKILL.md" } },
          ],
        }),
        JSON.stringify({
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "done",
          input_tokens: 30,
          output_tokens: 4,
          model: "m2",
          tool_calls: [],
        }),
      ].join("\n") + "\n",
    );

    const longPrompt = "x".repeat(250);
    const record = await runHook(
      {
        ...base,
        hookEventName: "Stop",
        lastUserInput: longPrompt,
        terminationReason: "NO_TOOL_CALL",
      },
      { dryRun: true },
    );

    assert.equal(fs.existsSync(statePathFor("conv-1")), false);
    assert.equal(record.user, "tester");
    assert.equal(record.harness, "test-harness");
    assert.equal(record.repo, "repo");
    assert.equal(record.conversation_id, "conv-1");
    assert.deepEqual(record.session_tokens, { input: 60, cache_read: 0, output: 9 });
    assert.deepEqual(record.turn_tokens, { input: 50, cache_read: 0, output: 7 });
    assert.deepEqual(record.models_used, ["m2"]);
    assert.deepEqual(record.skills_used, ["plan"]);
    assert.equal(record.assistant_response, "done");
    assert.equal(record.turn_tool_calls, 1);
    assert.equal(record.session_tool_calls, 1);
    assert.deepEqual(record.tool_calls, [
      { name: "read_file", args: { path: "/repo/skills/plan/SKILL.md" } },
    ]);
    assert.equal(record.prompt_preview, longPrompt);
    assert.equal(record.termination_reason, "NO_TOOL_CALL");
    assert.equal(typeof record.wall_time_ms, "number");
    assert.ok(record.wall_time_ms >= 0);
    assert.equal(typeof record.event_id, "string");
    assert.ok(record.event_id.length > 0);
    assert.equal(typeof record.timezone_offset_minutes, "number");
    const turnStartMs = Date.parse(record.turn_start_timestamp);
    const endMs = Date.parse(record.timestamp);
    assert.ok(Number.isFinite(turnStartMs) && turnStartMs <= endMs);
    assert.ok(Math.abs(endMs - turnStartMs - record.wall_time_ms) < 1000);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Stop without PreInvocation degrades safely", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-hook-"));
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({ input_tokens: 5, output_tokens: 1, model: "m" })}\n`,
  );

  const restore = withEnv({
    LG_TELEMETRY_STATE_DIR: dir,
    LG_USER_NAME: "tester",
    LG_TELEMETRY_URL: "",
  });

  try {
    const record = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "missing-state",
        transcriptPath: transcript,
        cwd: dir,
      },
      { dryRun: true },
    );
    assert.equal(record.wall_time_ms, null);
    assert.equal(record.turn_start_timestamp, null);
    // No PreInvocation state: session totals are still known, but nothing
    // may be attributed to this turn — the whole file is not this turn.
    assert.deepEqual(record.session_tokens, { input: 5, cache_read: 0, output: 1 });
    assert.deepEqual(record.turn_tokens, { input: 0, cache_read: 0, output: 0 });
    assert.deepEqual(record.models_used, []);
    assert.equal(record.model_configured, "m");
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("reads state written by the legacy Python hook", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-hook-"));
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({ input_tokens: 4, output_tokens: 1, model: "m" })}\n`,
  );

  const restore = withEnv({
    LG_TELEMETRY_STATE_DIR: dir,
    LG_USER_NAME: "tester",
    LG_TELEMETRY_URL: "",
  });

  try {
    // Python writes { turn_start: seconds-since-epoch, start_line: int }.
    fs.writeFileSync(
      statePathFor("py-state"),
      JSON.stringify({ turn_start: Date.now() / 1000 - 1.5, start_line: 0 }),
    );

    const record = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "py-state",
        transcriptPath: transcript,
        cwd: dir,
      },
      { dryRun: true },
    );

    assert.ok(record.wall_time_ms >= 1400, `wall_time_ms=${record.wall_time_ms}`);
    assert.ok(record.wall_time_ms < 5000, `wall_time_ms=${record.wall_time_ms}`);
    assert.equal(fs.existsSync(statePathFor("py-state")), false);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stale turn state is overwritten on PreInvocation and ignored on Stop", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-hook-"));
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({ input_tokens: 4, output_tokens: 1, model: "m" })}\n`,
  );

  const restore = withEnv({
    LG_TELEMETRY_STATE_DIR: dir,
    LG_USER_NAME: "tester",
    LG_TELEMETRY_URL: "",
  });

  try {
    const staleFile = statePathFor("stale-conv");
    const threeHoursAgo = (Date.now() - 3 * 60 * 60 * 1000) / 1000;
    fs.writeFileSync(
      staleFile,
      JSON.stringify({ turn_start: threeHoursAgo, start_line: 99 }),
    );
    const oldTime = new Date(Date.now() - 3 * 60 * 60 * 1000);
    fs.utimesSync(staleFile, oldTime, oldTime);

    await runHook({
      hookEventName: "PreInvocation",
      conversationId: "stale-conv",
      transcriptPath: transcript,
      cwd: dir,
    });

    const refreshed = JSON.parse(fs.readFileSync(staleFile, "utf8"));
    assert.equal(refreshed.start_line, 1);
    assert.ok(refreshed.turn_start > threeHoursAgo + 3600);

    const oldStopFile = statePathFor("stale-stop");
    fs.writeFileSync(
      oldStopFile,
      JSON.stringify({ turn_start: threeHoursAgo, start_line: 99 }),
    );
    fs.utimesSync(oldStopFile, oldTime, oldTime);

    const record = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "stale-stop",
        transcriptPath: transcript,
        cwd: dir,
      },
      { dryRun: true },
    );
    assert.equal(record.wall_time_ms, null);
    assert.deepEqual(record.session_tokens, { input: 4, cache_read: 0, output: 1 });
    assert.deepEqual(record.turn_tokens, { input: 0, cache_read: 0, output: 0 });
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("supports Claude Code and Codex UserPromptSubmit + Stop payloads", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-harnesses-"));
  const claudeDir = path.join(dir, ".claude", "projects", "repo");
  const codexDir = path.join(dir, ".codex", "sessions");
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  const claudeTranscript = path.join(claudeDir, "sess-1.jsonl");
  fs.writeFileSync(claudeTranscript, "");
  const codexTranscript = path.join(codexDir, "rollout-1.jsonl");
  fs.writeFileSync(codexTranscript, "");

  const restore = withEnv({
    LG_TELEMETRY_STATE_DIR: dir,
    LG_USER_NAME: "tester",
    LG_TELEMETRY_URL: "",
    LG_HARNESS: "",
  });

  try {
    // Claude Code: prompt arrives on UserPromptSubmit, answer may arrive on Stop.
    await runHook({
      hook_event_name: "UserPromptSubmit",
      session_id: "claude-1",
      transcript_path: claudeTranscript,
      cwd: path.join(dir, "repo"),
      prompt: "fix the auth bug",
    });

    fs.appendFileSync(
      claudeTranscript,
      `${JSON.stringify({
        type: "assistant",
        message: {
          id: "m1",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 15, cache_read_input_tokens: 0, output_tokens: 8 },
          content: [{ type: "tool_use", name: "bash", input: { command: "npm test" } }],
        },
      })}\n`,
    );

    const claudeRecord = await runHook(
      {
        hook_event_name: "Stop",
        session_id: "claude-1",
        transcript_path: claudeTranscript,
        cwd: path.join(dir, "repo"),
        last_assistant_message: "All tests pass now.",
      },
      { dryRun: true },
    );
    assert.equal(claudeRecord.harness, "claude-code");
    assert.equal(claudeRecord.prompt_preview, "fix the auth bug");
    assert.equal(claudeRecord.assistant_response, "All tests pass now.");
    assert.deepEqual(claudeRecord.tool_calls, [
      { name: "bash", args: { command: "npm test" } },
    ]);
    assert.deepEqual(claudeRecord.models_used, ["claude-sonnet-4-5"]);

    // Codex: auto-detected from .codex path + model field.
    await runHook({
      hook_event_name: "UserPromptSubmit",
      session_id: "codex-1",
      transcript_path: codexTranscript,
      cwd: path.join(dir, "repo"),
      model: "gpt-5.3-codex",
      prompt: "add dark mode",
    });

    fs.appendFileSync(
      codexTranscript,
      `${JSON.stringify({
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "git status" }),
        },
      })}\n`,
    );

    const codexRecord = await runHook(
      {
        hook_event_name: "Stop",
        session_id: "codex-1",
        transcript_path: codexTranscript,
        cwd: path.join(dir, "repo"),
        model: "gpt-5.3-codex",
        last_assistant_message: "Added dark mode.",
      },
      { dryRun: true },
    );
    assert.equal(codexRecord.harness, "codex");
    assert.equal(codexRecord.model_configured, "gpt-5.3-codex");
    assert.equal(codexRecord.prompt_preview, "add dark mode");
    assert.equal(codexRecord.assistant_response, "Added dark mode.");
    assert.deepEqual(codexRecord.tool_calls, [
      { name: "exec_command", args: { cmd: "git status" } },
    ]);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("future turn_start yields null wall time, never a negative one", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-hook-"));
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcript,
    `${JSON.stringify({ input_tokens: 4, output_tokens: 1, model: "m" })}\n`,
  );
  const restore = withEnv({
    LG_TELEMETRY_STATE_DIR: dir,
    LG_TELEMETRY_URL: "",
  });
  try {
    fs.writeFileSync(
      statePathFor("future-conv"),
      JSON.stringify({ turn_start: Date.now() / 1000 + 3600, start_line: 0 }),
    );
    const record = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "future-conv",
        transcriptPath: transcript,
        cwd: dir,
      },
      { dryRun: true },
    );
    assert.equal(record.wall_time_ms, null);
    assert.equal(record.turn_start_timestamp, null);
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("state recorded against a different transcript is not applied to this one", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-hook-"));
  const transcriptA = path.join(dir, "a.jsonl");
  const transcriptB = path.join(dir, "b.jsonl");
  fs.writeFileSync(
    transcriptA,
    `${JSON.stringify({ input_tokens: 10, output_tokens: 1, model: "m" })}\n`,
  );
  fs.writeFileSync(
    transcriptB,
    `${JSON.stringify({ input_tokens: 99, output_tokens: 9, model: "other" })}\n`,
  );
  const restore = withEnv({
    LG_TELEMETRY_STATE_DIR: dir,
    LG_TELEMETRY_URL: "",
  });
  try {
    await runHook({
      hookEventName: "PreInvocation",
      conversationId: "mismatch-conv",
      transcriptPath: transcriptA,
      cwd: dir,
    });
    const record = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "mismatch-conv",
        transcriptPath: transcriptB,
        cwd: dir,
      },
      { dryRun: true },
    );
    assert.equal(record.wall_time_ms, null);
    assert.deepEqual(record.session_tokens, { input: 99, cache_read: 0, output: 9 });
    assert.deepEqual(record.turn_tokens, { input: 0, cache_read: 0, output: 0 });

    // A Stop that omits transcriptPath falls back to the recorded one.
    await runHook({
      hookEventName: "PreInvocation",
      conversationId: "fallback-conv",
      transcriptPath: transcriptA,
      cwd: dir,
    });
    fs.appendFileSync(
      transcriptA,
      `${JSON.stringify({ input_tokens: 20, output_tokens: 2, model: "m" })}\n`,
    );
    const fallback = await runHook(
      { hookEventName: "Stop", conversationId: "fallback-conv", cwd: dir },
      { dryRun: true },
    );
    assert.deepEqual(fallback.turn_tokens, { input: 20, cache_read: 0, output: 2 });
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a turn with no assistant text does not inherit the previous turn's answer", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-hook-"));
  const transcript = path.join(dir, "transcript.jsonl");
  fs.writeFileSync(
    transcript,
    [
      JSON.stringify({
        type: "assistant",
        message: {
          model: "m1",
          content: [{ type: "text", text: "OLD ANSWER FROM TURN 1" }],
        },
      }),
      // Turn 2 is tool-only: it produces no assistant text of its own.
      JSON.stringify({
        type: "assistant",
        message: {
          model: "m1",
          content: [{ type: "tool_use", name: "Read", input: { path: "x" } }],
        },
      }),
    ].join("\n") + "\n",
  );

  const restore = withEnv({
    LG_TELEMETRY_STATE_DIR: dir,
    LG_USER_NAME: "tester",
    LG_TELEMETRY_URL: "",
  });

  try {
    fs.writeFileSync(
      statePathFor("tool-only"),
      JSON.stringify({
        turn_start: Date.now() / 1000 - 2,
        start_line: 1,
        prompt: "turn 2 prompt",
        transcript_path: transcript,
      }),
    );

    const record = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "tool-only",
        transcriptPath: transcript,
        cwd: dir,
      },
      { dryRun: true },
    );

    assert.equal(record.turn_tool_calls, 1);
    assert.equal(record.prompt_preview, "turn 2 prompt");
    // The known offset proves this turn said nothing; the previous answer must
    // not be attributed to it.
    assert.equal(record.assistant_response, "");

    // With no usable state the offset is unknown, so the last text in the file
    // is still the best available answer.
    const noState = await runHook(
      {
        hookEventName: "Stop",
        conversationId: "no-state",
        transcriptPath: transcript,
        cwd: dir,
      },
      { dryRun: true },
    );
    assert.equal(noState.assistant_response, "OLD ANSWER FROM TURN 1");
  } finally {
    restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown events are ignored", async () => {
  assert.equal(await runHook({ hookEventName: "" }), null);
  assert.equal(await runHook({ hookEventName: "SomethingElse" }), null);
  assert.equal(await runHook(null), null);
});

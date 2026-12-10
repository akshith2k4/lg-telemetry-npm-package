import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { countLines, parseTranscript } from "../src/transcript.mjs";

function tempFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lg-telemetry-transcript-"));
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return { dir, file };
}

const lines = [
  {
    input_tokens: 100,
    cache_read_tokens: 10,
    output_tokens: 5,
    model: "gemini-3-pro",
    tool_calls: [{ name: "read_file", args: { path: "/repo/skills/plan/SKILL.md" } }],
  },
  {
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    content: "First answer",
    input_tokens: 200,
    cache_read_tokens: 20,
    output_tokens: 10,
    model: "gemini-3-pro",
    tool_calls: [],
  },
  {
    input_tokens: 300,
    cache_read_tokens: 30,
    output_tokens: 15,
    model: "gemini-3-flash",
    tool_calls: [
      { name: "read_file", args: { path: "C:\\repo\\skills\\implement\\SKILL.md" } },
      { name: "read_file", args: { path: "/repo/skills/plan/SKILL.md" } },
    ],
  },
  {
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    content: "Second answer",
    input_tokens: 400,
    cache_read_tokens: 40,
    output_tokens: 20,
    model: "gemini-3-flash",
    tool_calls: [],
  },
];

test("countLines matches Python's line iterator", () => {
  const cases = [
    ["a\nb\n", 2],
    ["a\nb", 2],
    ["a\r\nb\r\n", 2],
    ["", 0],
  ];
  for (const [content, expected] of cases) {
    const { dir, file } = tempFile("t.jsonl", content);
    try {
      assert.equal(countLines(file), expected, JSON.stringify(content));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.equal(countLines(null), 0);
  assert.equal(countLines("/does/not/exist"), 0);
});

test("parseTranscript separates session and turn totals", () => {
  const { dir, file } = tempFile("transcript.jsonl", `${lines.map(JSON.stringify).join("\n")}\n`);
  try {
    const all = parseTranscript(file, 0);
    assert.deepEqual(all.sessionTokens, { input: 1000, cache_read: 100, output: 50 });
    assert.deepEqual(all.turnTokens, { input: 1000, cache_read: 100, output: 50 });
    assert.equal(all.sessionToolCalls, 3);
    assert.equal(all.turnToolCalls, 3);
    assert.deepEqual(all.models, ["gemini-3-pro", "gemini-3-flash"]);
    assert.deepEqual(all.skillsUsed, ["plan", "implement"]);
    assert.deepEqual(all.toolCalls, [
      { name: "read_file", args: { path: "/repo/skills/plan/SKILL.md" } },
      { name: "read_file", args: { path: "C:\\repo\\skills\\implement\\SKILL.md" } },
      { name: "read_file", args: { path: "/repo/skills/plan/SKILL.md" } },
    ]);
    assert.equal(all.assistantResponse, "First answer\n\nSecond answer");

    const turn = parseTranscript(file, 2);
    assert.deepEqual(turn.sessionTokens, { input: 1000, cache_read: 100, output: 50 });
    assert.deepEqual(turn.turnTokens, { input: 700, cache_read: 70, output: 35 });
    assert.equal(turn.sessionToolCalls, 3);
    assert.equal(turn.turnToolCalls, 2);
    assert.deepEqual(turn.models, ["gemini-3-flash"]);
    assert.deepEqual(turn.skillsUsed, ["implement", "plan"]);
    assert.deepEqual(turn.toolCalls, [
      { name: "read_file", args: { path: "C:\\repo\\skills\\implement\\SKILL.md" } },
      { name: "read_file", args: { path: "/repo/skills/plan/SKILL.md" } },
    ]);
    assert.equal(turn.assistantResponse, "Second answer");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("null startLine attributes nothing to the turn but keeps session totals", () => {
  const { dir, file } = tempFile("transcript.jsonl", `${lines.map(JSON.stringify).join("\n")}\n`);
  try {
    const stats = parseTranscript(file, null);
    assert.deepEqual(stats.sessionTokens, { input: 1000, cache_read: 100, output: 50 });
    assert.deepEqual(stats.turnTokens, { input: 0, cache_read: 0, output: 0 });
    assert.equal(stats.turnToolCalls, 0);
    assert.deepEqual(stats.toolCalls, []);
    assert.deepEqual(stats.models, []);
    assert.equal(stats.assistantResponse, "");
    assert.equal(stats.lastModel, "gemini-3-flash");
    assert.equal(stats.lastAssistantPart, "Second answer");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude cache creation tokens count as cache tokens", () => {
  const { dir, file } = tempFile(
    "claude.jsonl",
    `${JSON.stringify({
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-5",
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 50,
          cache_creation_input_tokens: 7,
          output_tokens: 5,
        },
        content: [{ type: "text", text: "hi" }],
      },
    })}\n`,
  );
  try {
    const stats = parseTranscript(file, 0);
    assert.deepEqual(stats.turnTokens, { input: 10, cache_read: 57, output: 5 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("caps the assistant response at the receiver limit", () => {
  const content = "x".repeat(200_005);
  const { dir, file } = tempFile(
    "big.jsonl",
    `${JSON.stringify({
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content,
    })}\n`,
  );
  try {
    const stats = parseTranscript(file, 0);
    assert.equal(stats.assistantResponse.length, 200_001);
    assert.equal(stats.assistantResponse.endsWith("…"), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseTranscript ignores malformed steps and missing files", () => {
  const { dir, file } = tempFile(
    "transcript.jsonl",
    `${JSON.stringify({ input_tokens: 7, output_tokens: 1 })}\nnot-json\n[]\n`,
  );
  try {
    const stats = parseTranscript(file, 0);
    assert.deepEqual(stats.sessionTokens, { input: 7, cache_read: 0, output: 1 });
    assert.equal(stats.sessionToolCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(parseTranscript(null, 0).turnTokens, {
    input: 0,
    cache_read: 0,
    output: 0,
  });
});

test("parseTranscript parses Claude Code JSONL and deduplicates streaming message ids", () => {
  const claudeLines = [
    {
      type: "user",
      message: { role: "user", content: "hi" },
    },
    {
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 10, cache_read_input_tokens: 50, output_tokens: 5 },
        content: [
          { type: "tool_use", name: "Read", input: { file_path: "/repo/skills/plan/SKILL.md" } },
        ],
      },
    },
    {
      type: "assistant",
      message: {
        id: "msg_1",
        model: "claude-sonnet-4-5",
        usage: { input_tokens: 10, cache_read_input_tokens: 50, output_tokens: 20 },
        content: [{ type: "text", text: "Finished reading the plan skill." }],
      },
    },
  ];
  const { dir, file } = tempFile(
    "claude.jsonl",
    `${claudeLines.map(JSON.stringify).join("\n")}\n`,
  );
  try {
    const stats = parseTranscript(file, 1);
    assert.deepEqual(stats.turnTokens, { input: 10, cache_read: 50, output: 20 });
    assert.deepEqual(stats.sessionTokens, { input: 10, cache_read: 50, output: 20 });
    assert.equal(stats.turnToolCalls, 1);
    assert.deepEqual(stats.toolCalls, [
      { name: "Read", args: { file_path: "/repo/skills/plan/SKILL.md" } },
    ]);
    assert.deepEqual(stats.skillsUsed, ["plan"]);
    assert.deepEqual(stats.models, ["claude-sonnet-4-5"]);
    assert.equal(stats.assistantResponse, "Finished reading the plan skill.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseTranscript parses Codex rollout JSONL", () => {
  const codexLines = [
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 5, cached_input_tokens: 2, output_tokens: 1 },
        },
      },
    },
    {
      type: "turn_context",
      payload: { model: "gpt-5.3-codex" },
    },
    {
      type: "response_item",
      payload: {
        type: "function_call",
        name: "read_file",
        arguments: JSON.stringify({ path: "/repo/skills/verify/SKILL.md" }),
      },
    },
    {
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 25 },
        },
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Verified the endpoints." }],
      },
    },
  ];
  const { dir, file } = tempFile(
    "rollout.jsonl",
    `${codexLines.map(JSON.stringify).join("\n")}\n`,
  );
  try {
    const stats = parseTranscript(file, 1);
    assert.deepEqual(stats.sessionTokens, { input: 105, cache_read: 42, output: 26 });
    assert.deepEqual(stats.turnTokens, { input: 100, cache_read: 40, output: 25 });
    assert.equal(stats.turnToolCalls, 1);
    assert.deepEqual(stats.toolCalls, [
      { name: "read_file", args: { path: "/repo/skills/verify/SKILL.md" } },
    ]);
    assert.deepEqual(stats.skillsUsed, ["verify"]);
    assert.deepEqual(stats.models, ["gpt-5.3-codex"]);
    assert.equal(stats.assistantResponse, "Verified the endpoints.");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

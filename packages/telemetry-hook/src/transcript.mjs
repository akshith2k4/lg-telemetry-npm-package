import fs from "node:fs";

const SKILL_RE = /(?:^|[/\\])skills[/\\]([a-zA-Z0-9_-]+)[/\\]SKILL\.md/g;
const READ_TOOLS = new Set(["read_file", "view_file", "Read"]);
const MAX_RESPONSE_CHARS = 200_000;

function splitLines(text) {
  // Python opens transcripts with universal newlines; match that here.
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Line count matching `sum(1 for _ in file)` in the Python hook. */
export function countLines(filePath) {
  if (!filePath) return 0;
  try {
    const buf = fs.readFileSync(filePath);
    if (buf.length === 0) return 0;
    let lines = 0;
    for (let i = 0; i < buf.length; i += 1) {
      const byte = buf[i];
      if (byte === 0x0a) {
        lines += 1;
      } else if (byte === 0x0d && buf[i + 1] !== 0x0a) {
        lines += 1;
      }
    }
    const last = buf[buf.length - 1];
    if (last !== 0x0a && last !== 0x0d) lines += 1;
    return lines;
  } catch {
    return 0;
  }
}

function tokenCount(value) {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
}

function addTokens(target, source) {
  target.input += source.input;
  target.cache_read += source.cache_read;
  target.output += source.output;
}

function skillNamesFromArgs(args) {
  const text =
    typeof args === "string" ? args : collectStrings(args).join("\n");
  return Array.from(text.matchAll(SKILL_RE), (match) => match[1]);
}

function collectStrings(value, output = []) {
  if (typeof value === "string") {
    output.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, output);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, output);
  }
  return output;
}

function parseStep(raw) {
  try {
    const step = JSON.parse(raw);
    return step && typeof step === "object" && !Array.isArray(step) ? step : null;
  } catch {
    return null;
  }
}

function parseJsonArgs(raw) {
  if (typeof raw !== "string") return raw ?? null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function recordToolCalls(calls, inTurn, state) {
  const valid = calls.filter(
    (call) =>
      call && typeof call === "object" && typeof call.name === "string" && call.name,
  );
  state.sessionToolCalls += valid.length;
  if (!inTurn) return;
  state.turnToolCalls += valid.length;

  for (const call of valid) {
    const name = call.name;
    state.toolCallDetails.push({ name, args: call.args ?? null });
    if (!READ_TOOLS.has(name)) continue;
    for (const skill of skillNamesFromArgs(call.args)) {
      if (!state.skillsUsed.includes(skill)) state.skillsUsed.push(skill);
    }
  }
}

function recordModel(model, inTurn, state) {
  if (typeof model !== "string" || !model) return;
  state.lastModel = model;
  if (inTurn && !state.models.includes(model)) {
    state.models.push(model);
  }
}

function noteAssistantText(state, text, inTurn, target) {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed) return;
  state.lastAssistantPart = trimmed;
  if (inTurn) state[target].push(trimmed);
}

function processClaudeStep(step, inTurn, state) {
  const msg = step.message;
  if (!msg || typeof msg !== "object") return false;

  recordModel(msg.model, inTurn, state);

  const usage = msg.usage;
  if (usage && typeof usage === "object") {
    const counts = {
      input: tokenCount(usage.input_tokens),
      // Anthropic reports cache reads and writes separately; count both as
      // cache tokens or cache-creation turns are silently undercounted.
      cache_read:
        tokenCount(usage.cache_read_input_tokens) +
        tokenCount(usage.cache_creation_input_tokens),
      output: tokenCount(usage.output_tokens),
    };
    const msgId = typeof msg.id === "string" && msg.id ? msg.id : null;
    if (msgId) {
      const prev = state.claudeUsageById.get(msgId);
      state.claudeUsageById.set(msgId, {
        counts,
        inTurn: Boolean(prev?.inTurn || inTurn),
      });
    } else {
      addTokens(state.sessionTokens, counts);
      if (inTurn) addTokens(state.turnTokens, counts);
    }
  }

  const blocks = Array.isArray(msg.content) ? msg.content : [];
  const calls = [];
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "tool_use" && typeof block.name === "string") {
      calls.push({ name: block.name, args: block.input ?? null });
    } else if (step.type === "assistant" && block.type === "text") {
      noteAssistantText(state, block.text, inTurn, "assistantParts");
    }
  }
  if (calls.length > 0) recordToolCalls(calls, inTurn, state);
  return true;
}

function processCodexStep(step, inTurn, state) {
  const payload = step.payload;
  if (!payload || typeof payload !== "object") return false;

  if (step.type === "turn_context") {
    recordModel(payload.model, inTurn, state);
    return true;
  }

  if (step.type === "event_msg") {
    if (payload.type === "token_count") {
      const last = payload.info?.last_token_usage;
      if (last && typeof last === "object") {
        const counts = {
          input: tokenCount(last.input_tokens),
          cache_read: tokenCount(last.cached_input_tokens),
          output: tokenCount(last.output_tokens),
        };
        addTokens(state.sessionTokens, counts);
        if (inTurn) addTokens(state.turnTokens, counts);
      }
      return true;
    }
    if (payload.type === "agent_message") {
      noteAssistantText(state, payload.message, inTurn, "codexFallbackParts");
      return true;
    }
    return true;
  }

  if (step.type === "response_item") {
    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const args =
        payload.arguments !== undefined
          ? parseJsonArgs(payload.arguments)
          : (payload.input ?? null);
      recordToolCalls([{ name: payload.name, args }], inTurn, state);
      return true;
    }
    if (payload.type === "message" && payload.role === "assistant") {
      const content = Array.isArray(payload.content) ? payload.content : [];
      for (const item of content) {
        if (item && typeof item === "object") {
          noteAssistantText(state, item.text, inTurn, "assistantParts");
        }
      }
      return true;
    }
    return true;
  }

  return false;
}

function processAntigravityStep(step, inTurn, state) {
  const counts = {
    input: tokenCount(step?.input_tokens),
    cache_read: tokenCount(step?.cache_read_tokens),
    output: tokenCount(step?.output_tokens),
  };
  addTokens(state.sessionTokens, counts);
  if (inTurn) addTokens(state.turnTokens, counts);

  const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
  recordToolCalls(toolCalls, inTurn, state);

  recordModel(step.model, inTurn, state);

  if (step.source === "MODEL" && step.type === "PLANNER_RESPONSE") {
    noteAssistantText(state, step.content, inTurn, "assistantParts");
  }
}

/**
 * Parse an Antigravity, Claude Code, or Codex transcript JSONL file.
 *
 * Session totals cover the whole file; turn totals only cover entries at or
 * after `startLine`, which is the offset recorded by PreInvocation / UserPromptSubmit.
 * Passing `startLine: null` means the turn offset is unknown (no valid
 * PreInvocation state): session totals are still computed, but nothing is
 * attributed to the turn. Attributing the whole file to the turn in that
 * case double-counts the entire session on every such Stop.
 */
export function parseTranscript(filePath, startLine = 0) {
  const state = {
    sessionTokens: { input: 0, cache_read: 0, output: 0 },
    turnTokens: { input: 0, cache_read: 0, output: 0 },
    sessionToolCalls: 0,
    turnToolCalls: 0,
    toolCallDetails: [],
    models: [],
    skillsUsed: [],
    assistantParts: [],
    codexFallbackParts: [],
    claudeUsageById: new Map(),
    lastModel: null,
    lastAssistantPart: "",
  };

  const start =
    startLine === null
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.trunc(Number(startLine) || 0));
  let content = "";
  if (filePath) {
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      content = "";
    }
  }

  splitLines(content).forEach((raw, index) => {
    const step = parseStep(raw.trim());
    if (!step) return;

    const inTurn = index >= start;
    if (
      (step.type === "assistant" || step.type === "user") &&
      processClaudeStep(step, inTurn, state)
    ) {
      return;
    }
    if (
      (step.type === "event_msg" ||
        step.type === "response_item" ||
        step.type === "turn_context") &&
      processCodexStep(step, inTurn, state)
    ) {
      return;
    }
    processAntigravityStep(step, inTurn, state);
  });

  for (const { counts, inTurn } of state.claudeUsageById.values()) {
    addTokens(state.sessionTokens, counts);
    if (inTurn) addTokens(state.turnTokens, counts);
  }

  const parts =
    state.assistantParts.length > 0
      ? state.assistantParts
      : state.codexFallbackParts;
  let assistantResponse = parts.join("\n\n");
  if (assistantResponse.length > MAX_RESPONSE_CHARS) {
    assistantResponse = `${assistantResponse.slice(0, MAX_RESPONSE_CHARS)}…`;
  }

  return {
    sessionTokens: state.sessionTokens,
    turnTokens: state.turnTokens,
    sessionToolCalls: state.sessionToolCalls,
    turnToolCalls: state.turnToolCalls,
    toolCalls: state.toolCallDetails,
    models: state.models,
    skillsUsed: state.skillsUsed,
    assistantResponse,
    lastModel: state.lastModel,
    lastAssistantPart: state.lastAssistantPart,
  };
}

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfig } from "./config.mjs";
import { shipAsync } from "./ship.mjs";
import { countLines, parseTranscript } from "./transcript.mjs";
import { getUserInfo } from "./user.mjs";

const STATE_PREFIX = "lg_telemetry_turn_";
const STATE_TTL_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_TELEMETRY_URL = "https://linengrassskills.vercel.app/api/telemetry";
const DISABLED_URLS = new Set(["off", "none", "false", "disabled"]);

/** Resolve where a record should go. Environment wins over the config file, then default URL. */
export function resolveTarget() {
  const envUrl = (process.env.LG_TELEMETRY_URL ?? "").trim();
  if (
    process.env.LG_TELEMETRY_DISABLED === "1" ||
    DISABLED_URLS.has(envUrl.toLowerCase())
  ) {
    return { url: "", key: "" };
  }
  const config = loadConfig();
  if (!envUrl && DISABLED_URLS.has((config.url || "").trim().toLowerCase())) {
    return { url: "", key: "" };
  }
  const envKey = (
    process.env.LG_TELEMETRY_KEY ??
    process.env.LG_TELEMETRY_API_KEY ??
    ""
  ).trim();
  const configUrl = (config.url || "").trim();
  const configKey = (config.key || "").trim();
  return {
    url: envUrl || configUrl || DEFAULT_TELEMETRY_URL,
    key: envKey || configKey,
  };
}

function stateDirectory() {
  return (process.env.LG_TELEMETRY_STATE_DIR ?? "").trim() || os.tmpdir();
}

function safeConversationId(value) {
  return String(value ?? "").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "unknown";
}

/** Exported so tests (and future tooling) can find the turn state file. */
export function statePathFor(conversationId) {
  return path.join(stateDirectory(), `${STATE_PREFIX}${safeConversationId(conversationId)}.json`);
}

function isStaleState(file, now = Date.now()) {
  try {
    return now - fs.statSync(file).mtimeMs > STATE_TTL_MS;
  } catch {
    return false;
  }
}

function emptyState() {
  return { turnStartMs: null, startLine: null, prompt: "", hasState: false, transcriptPath: null };
}

function readState(file, now = Date.now()) {
  if (!fs.existsSync(file) || isStaleState(file, now)) {
    return emptyState();
  }
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    const rawStart = Number(state?.turn_start);
    const turnStartMs =
      Number.isFinite(rawStart) && rawStart > 0
        ? rawStart > 1e12
          ? rawStart
          : rawStart * 1000
        : null;
    if (turnStartMs && now - turnStartMs > STATE_TTL_MS) {
      return emptyState();
    }
    const rawLine = Number(state?.start_line);
    const startLine = Number.isFinite(rawLine) && rawLine > 0 ? Math.trunc(rawLine) : 0;
    const prompt = typeof state?.prompt === "string" ? state.prompt : "";
    const transcriptPath =
      typeof state?.transcript_path === "string" && state.transcript_path
        ? state.transcript_path
        : null;
    // hasState distinguishes "PreInvocation recorded offset 0" (genuine
    // first turn) from "no state at all". The old code returned startLine 0
    // for both, so a missing/stale state attributed the whole transcript
    // to the turn and double-counted the session.
    return { turnStartMs, startLine, prompt, hasState: true, transcriptPath };
  } catch {
    return emptyState();
  }
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  try {
    // mode only applies on creation; tighten a pre-existing (e.g. Python
    // hook-created) file that may hold a full prompt at looser permissions.
    fs.chmodSync(file, 0o600);
  } catch {
    // Best-effort on platforms without POSIX chmod.
  }
}

function removeState(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // Already gone or not writable; telemetry must not care.
  }
}

function pickCwd(payload) {
  const fromPayload = payload.cwd;
  if (typeof fromPayload === "string" && fromPayload) return fromPayload;
  const firstWorkspace = Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : "";
  return typeof firstWorkspace === "string" ? firstWorkspace : "";
}

function pickTranscript(payload) {
  const raw = payload.transcriptPath || payload.transcript_path || "";
  return typeof raw === "string" && raw ? path.resolve(raw) : null;
}

function resolveHarness(payload, options, transcriptPath) {
  const explicit = (options.harness || process.env.LG_HARNESS || "").trim();
  if (explicit) return explicit;
  const tp = (transcriptPath || "").replace(/\\/g, "/");
  if (tp.includes("/.claude/")) return "claude-code";
  if (tp.includes("/.codex/")) return "codex";
  if (typeof payload.hook_event_name === "string" && typeof payload.model === "string") {
    return "codex";
  }
  if (typeof payload.hook_event_name === "string" && !payload.hookEventName) {
    return "claude-code";
  }
  return "antigravity";
}

function pickPrompt(payload, statePrompt = "") {
  const fromPayload =
    typeof payload.lastUserInput === "string" && payload.lastUserInput
      ? payload.lastUserInput
      : typeof payload.prompt === "string" && payload.prompt
        ? payload.prompt
        : "";
  return fromPayload || statePrompt || "";
}

/**
 * Handle one hook event.
 *
 * Returns null for hook mode (the caller prints `{}`) and the built record in
 * dry-run mode so `--dry-run` can show exactly what would be shipped.
 */
export async function runHook(payload, options = {}) {
  const event =
    typeof payload?.hookEventName === "string"
      ? payload.hookEventName
      : typeof payload?.hook_event_name === "string"
        ? payload.hook_event_name
        : "";
  if (!event) return null;

  const conversationId = payload.conversationId || payload.session_id || "unknown";
  const transcriptPath = pickTranscript(payload);
  const stateFile = statePathFor(conversationId);

  if (event === "PreInvocation" || event === "UserPromptSubmit") {
    // Only the first pre-hook of a turn opens the timer, matching the Python
    // hook (and leaving state written by it readable), unless the file is stale.
    if (!fs.existsSync(stateFile) || isStaleState(stateFile)) {
      writeState(stateFile, {
        turn_start: Date.now() / 1000,
        start_line: countLines(transcriptPath),
        prompt: pickPrompt(payload),
        transcript_path: transcriptPath,
      });
    }
    return null;
  }

  if (event !== "Stop") return null;

  const now = Date.now();
  const state = readState(stateFile, now);
  removeState(stateFile);

  // The recorded offset/timer are only meaningful for the transcript they
  // were recorded against. A Stop naming a different transcript (resumed or
  // switched conversation) must not apply them to the wrong file.
  let { turnStartMs, startLine, hasState } = state;
  const statePrompt = state.prompt;
  if (
    hasState &&
    state.transcriptPath &&
    transcriptPath &&
    path.resolve(state.transcriptPath) !== path.resolve(transcriptPath)
  ) {
    turnStartMs = null;
    startLine = null;
    hasState = false;
  }
  const effectiveTranscriptPath = transcriptPath || state.transcriptPath || null;

  const stats = parseTranscript(
    effectiveTranscriptPath,
    hasState ? startLine : null,
  );
  const cwd = pickCwd(payload);
  const userInfo = getUserInfo(cwd);
  const payloadAssistantMessage =
    typeof payload.last_assistant_message === "string"
      ? payload.last_assistant_message.trim()
      : "";
  // `lastAssistantPart` is the last assistant text in the WHOLE file, so it is
  // only a sane guess when the turn offset is unknown (Stop with no usable
  // PreInvocation state). With a known offset, a turn that produced no text of
  // its own — tool-only, canceled — must stay empty instead of inheriting the
  // previous turn's answer.
  const assistantResponse =
    stats.assistantResponse ||
    payloadAssistantMessage ||
    (hasState ? "" : stats.lastAssistantPart) ||
    "";
  const nonEmpty = (value) =>
    typeof value === "string" && value ? value : null;
  const configuredModel =
    nonEmpty(payload.modelName) ||
    nonEmpty(payload.model) ||
    stats.models[0] ||
    stats.lastModel ||
    null;
  // A turn_start in the future means the clock stepped backwards (or the
  // state came from a skewed clock): the duration is unknown, not negative.
  const validTurnStartMs =
    hasState && turnStartMs && turnStartMs <= now ? turnStartMs : null;

  const record = {
    // Idempotency key: a retried/redelivered payload carries the same
    // event_id, so the ingest can deduplicate instead of counting the
    // same turn twice (identical timestamps/wall/tokens in the timeline).
    event_id: randomUUID(),
    // End-of-turn instant, UTC ISO. Renderers must convert to local time;
    // timezone_offset_minutes (local = UTC + offset) is shipped so a
    // UTC-naive display can be fixed without guessing the zone.
    timestamp: new Date(now).toISOString(),
    turn_start_timestamp: validTurnStartMs
      ? new Date(validTurnStartMs).toISOString()
      : null,
    timezone_offset_minutes: -new Date(now).getTimezoneOffset(),
    user: userInfo.user,
    user_email: userInfo.userEmail,
    os_user: userInfo.osUser,
    harness: resolveHarness(payload, options, effectiveTranscriptPath),
    conversation_id: String(conversationId),
    repo: cwd ? path.basename(cwd) : "",
    cwd,
    model_configured: configuredModel,
    models_used: stats.models,
    skills_used: stats.skillsUsed,
    assistant_response: assistantResponse,
    wall_time_ms: validTurnStartMs
      ? Math.max(0, Math.round(now - validTurnStartMs))
      : null,
    turn_tokens: stats.turnTokens,
    session_tokens: stats.sessionTokens,
    turn_tool_calls: stats.turnToolCalls,
    session_tool_calls: stats.sessionToolCalls,
    tool_calls: stats.toolCalls,
    termination_reason: payload.terminationReason ?? "",
    prompt_preview: pickPrompt(payload, statePrompt),
  };

  if (options.dryRun) return record;

  const { url, key } = resolveTarget();
  if (url) shipAsync({ url, key, record });
  return null;
}

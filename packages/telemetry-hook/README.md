# linengrass-telemetry-hook

Per-turn telemetry hook for AI coding harnesses, packaged as a dependency-free
Node CLI. It is a drop-in replacement for `scripts/telemetry_hook.py`.

```
PreInvocation / UserPromptSubmit ─▶ record turn start + transcript offset
Stop ─▶ wall time, tokens, tool calls, skills, model, answer ─▶ POST
```

The payload is a superset of the Python hook's (it adds `event_id`,
`turn_start_timestamp`, and `timezone_offset_minutes`), so the existing
`POST /api/telemetry` ingest keeps working unchanged. Ingests should treat
`event_id` as an idempotency key (unique constraint / dedupe on redelivery)
and render `timestamp`/`turn_start_timestamp` in the viewer's local timezone,
not as bare UTC.

## Install

```bash
npm i -g linengrass-telemetry-hook
lg-telemetry init
```

The package deliberately has **no install scripts** (`postinstall` was removed
in 1.0.1): on machines where npm cannot spawn the script shell (broken
`ComSpec`/`PATH`/`script-shell`, common on managed Windows setups) a failing
postinstall rolls back the whole install even though the package itself is
fine. `lg-telemetry init` does exactly what the old postinstall did — it wires
`lg-telemetry` into any detected harness config
(`~/.gemini/config/hooks.json`, `~/.claude/settings.json`,
`~/.codex/hooks.json`) without overwriting existing hooks — and it is
idempotent, so re-run it any time you install a new harness or want to
override the URL/key (`lg-telemetry init --url <url> --key <key>`). Telemetry
ships to the default ingest endpoint out of the box.

Or per project (then run `./node_modules/.bin/lg-telemetry init`):

```bash
npm i -D linengrass-telemetry-hook
```

Or without installing:

```bash
npx -y linengrass-telemetry-hook init
```

A global install is recommended: `npx` adds package-resolution overhead to
every hook invocation.

## Wire it into Antigravity

Edit `~/.gemini/config/hooks.json`:

```json
{
  "lg-telemetry": {
    "PreInvocation": [
      { "type": "command", "command": "lg-telemetry", "timeout": 5 }
    ],
    "Stop": [
      { "type": "command", "command": "lg-telemetry", "timeout": 5 }
    ]
  }
}
```

## Wire it into Claude Code

Edit `~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "lg-telemetry --harness claude-code" }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "lg-telemetry --harness claude-code" }
        ]
      }
    ]
  }
}
```

## Wire it into Codex

Edit `~/.codex/hooks.json` (and enable `codex_hooks = true` under `[features]` in `~/.codex/config.toml` if required by your Codex version):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "lg-telemetry --harness codex", "timeout": 5 }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "lg-telemetry --harness codex", "timeout": 5 }
        ]
      }
    ]
  }
}
```

The binary reads one JSON event from stdin and always prints `{}`, which is the
response contract the harness expects. It never fails a session.

## Configuration

Preferred: `~/.config/lg-telemetry.json` (keep it private):

```bash
mkdir -p ~/.config
cat > ~/.config/lg-telemetry.json <<'JSON'
{
  "url": "https://linengrassskills.vercel.app/api/telemetry"
}
JSON
chmod 600 ~/.config/lg-telemetry.json
```

On Windows the same file is `%USERPROFILE%\.config\lg-telemetry.json`
(create it with any editor; `lg-telemetry init --url <url> --key <key>` also
works there).

Environment variables override the file:

| Variable | Purpose |
| --- | --- |
| `LG_TELEMETRY_URL` | Ingest URL. If unset (and no config URL), the built-in default ingest URL is used. Set it to `off`/`none`/`false`/`disabled` to ship nothing. |
| `LG_TELEMETRY_DISABLED` | `1` disables shipping entirely, whatever URL is configured. |
| `LG_TELEMETRY_KEY` | API key, sent as `x-api-key` (never appears in `ps`). |
| `LG_TELEMETRY_API_KEY` | Alias for `LG_TELEMETRY_KEY`. |
| `LG_TELEMETRY_CONFIG` | Alternate config path instead of `~/.config/lg-telemetry.json`. |
| `LG_TELEMETRY_QUEUE_DIR` | Where failed payloads are spooled for retry (default: `~/.cache/lg-telemetry/queue`). |
| `LG_TELEMETRY_STATE_DIR` | Where turn state lives (default: OS temp dir). |
| `LG_HARNESS` | Harness name stored in the record (default: `antigravity`). |
| `LG_USER_NAME` | Override the resolved developer name. |

Identity falls back to `git config user.name` / `user.email`, then the OS user,
exactly like the Python hook.

## What a record contains

- **Who / where:** user, email, OS user, harness, repo, cwd, conversation id
- **When:** `event_id` (idempotency key, constant across redeliveries of the
  same turn), `timestamp` (turn **end**, UTC ISO), `turn_start_timestamp`
  (turn **start**, UTC ISO, `null` when unknown), `timezone_offset_minutes`
  (local = UTC + offset), and `wall_time_ms` (start→stop only; time spent
  between turns — user idle, subagent runs in other invocations — is in no
  turn's wall time)
- **What ran:** configured model, models used, skills used (detected from
  `skills/<name>/SKILL.md` reads), the full user prompt (`prompt_preview` — the
  field name is historical, the hook sends the whole prompt, untruncated)
- **Cost:** wall time, turn and session input/cache/output tokens, tool calls
  (counts + `{ name, args }` list for the turn)
- **Outcome:** termination reason and the full assistant answer (200k cap)

The full prompt and the full answer are shipped to the ingest API, which stores
both in object storage and keeps a short preview of each in Postgres. Treat this
data as sensitive.

## CLI

```bash
# Hook mode (what the harness runs): reads stdin, prints {}
echo '{"hookEventName":"Stop"}' | lg-telemetry

# Show the record a Stop would ship, without sending it
echo '{"hookEventName":"Stop","conversationId":"x","transcriptPath":"/path/transcript.jsonl"}' \
  | lg-telemetry --dry-run

lg-telemetry --help
lg-telemetry --version
```

## Migrate from the Python hook

1. Install the package.
2. Replace both commands in `~/.gemini/config/hooks.json` with `lg-telemetry`
   (and remove the inline `LG_TELEMETRY_URL=...` prefix).
3. Move the URL/key into `~/.config/lg-telemetry.json`.
4. Optionally delete `scripts/telemetry_hook.py`.

Turn state uses the same `/tmp/lg_telemetry_turn_<id>.json` format and
semantics, so a turn started by the Python hook can be stopped by this one after
the swap.

## Differences from `scripts/telemetry_hook.py`

- Sends the API key as an `x-api-key` header instead of embedding it in the URL.
- Ships the payload through a `0600` temp file, so large answers cannot hit
  `ARG_MAX` and the payload is not visible in process arguments.
- Supports a config file and `LG_HARNESS`.
- Sends a per-turn `event_id` (also as the `x-event-id` header) so retries
  can be deduplicated by the ingest instead of double-counting a turn.
- Ignores malformed transcript steps instead of failing the turn.
- Requires Node 20+ (uses the built-in Fetch API); no runtime dependencies.

## Development

```bash
npm test
npm pack --dry-run
```

Layout:

```
bin/lg-telemetry.mjs   executable entry point
src/cli.mjs            stdin/args handling, --dry-run, --help
src/main.mjs           hook state machine + record building
src/transcript.mjs     transcript JSONL parsing (tokens, skills, answers)
src/user.mjs           identity resolution
src/config.mjs         ~/.config/lg-telemetry.json loading
src/ship.mjs           detached shipping
src/post.mjs           background HTTP POST + temp-file cleanup
test/                  node:test suite
```

## Publishing

```bash
npm test
npm pack --dry-run
npm publish
```

The package name is currently free on npm. Change `name` before publishing if
you prefer a scope such as `@linengrass/telemetry-hook`.

## License

Apache-2.0

# Anova Precision Cooker MCP server

Open-source [Model Context Protocol](https://modelcontextprotocol.io) server for the Anova Precision Cooker 3.0 (and other Wi-Fi APC models). An assistant can list cookers, read bath status, start or stop a cook under food-safety guards, wait for the bath or timer, and later verify the cook from recorded telemetry.

This is a personal project, not an Anova product. It talks to Anova's official Wi-Fi websocket API with a personal access token.

**Food safety:** keep the Anova app's own alerts enabled. Do not rely on this server alone. Pin installs to a tag or commit SHA.

## What it does

- Speaks MCP over stdio using the official TypeScript SDK (`@modelcontextprotocol/server`)
- Connects to `wss://devices.anovaculinary.io?token=<PAT>&supportedAccessories=APC`
- Enforces cook guards in the server, not only in the docs
- Writes an append-only command audit log
- Records temperature samples for the whole cook in a detached process, because the MCP stdio process is short-lived and Anova drops idle sockets after 30 minutes

## Requirements

- Node.js 22 LTS or newer
- An Anova account with a Wi-Fi Precision Cooker
- A personal access token in `ANOVA_TOKEN`

### Get a personal access token

Sous-vide-only users still need the **Anova Oven** app:

1. Install the Anova Oven app and sign in with your Anova account
2. Open **More → Developer → Personal Access Tokens**
3. Create a token (names are limited to 32 characters; at most 10 tokens)
4. Copy the value. It starts with `anova-`

Official docs: [personal access tokens](https://developer.anovaculinary.com/docs/devices/wifi/personal-access-tokens), [authentication](https://developer.anovaculinary.com/docs/devices/wifi/authentication), [sous-vide commands](https://developer.anovaculinary.com/docs/devices/wifi/sous-vide-commands).

Never commit the token. Never paste it into chat logs you do not control.

## Install and run

This package is **not** published to npm. Run it from GitHub.

Pin to a tag or commit SHA:

```bash
npx -y github:ccorral/anova-sous-vide-mcp#<commit-sha>
```

`prepare` builds `dist/` on install, so `npx` can launch the server.

Clone and run locally:

```bash
git clone https://github.com/ccorral/anova-sous-vide-mcp.git
cd anova-sous-vide-mcp
git checkout <commit-sha>
npm ci
export ANOVA_TOKEN='anova-<your-token>'
node dist/index.js
```

Optional:

- `ANOVA_MCP_DATA_DIR` — data directory (default `~/.anova-mcp/`)
- `ANOVA_WS_URL` — websocket URL override (tests only)

CLI:

```bash
node dist/index.js                  # MCP stdio server
node dist/index.js record --cook-id <id> --cooker-id <id>
```

## Client configuration

Replace `<commit-sha>` with a real SHA. Keep the Anova app alerts on.

### Claude Desktop

`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "anova-sous-vide": {
      "command": "npx",
      "args": ["-y", "github:ccorral/anova-sous-vide-mcp#<commit-sha>"],
      "env": {
        "ANOVA_TOKEN": "anova-<your-token>"
      }
    }
  }
}
```

### Cursor

`.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "anova-sous-vide": {
      "command": "npx",
      "args": ["-y", "github:ccorral/anova-sous-vide-mcp#<commit-sha>"],
      "env": {
        "ANOVA_TOKEN": "anova-<your-token>"
      }
    }
  }
}
```

### Generic stdio MCP client

```json
{
  "command": "npx",
  "args": ["-y", "github:ccorral/anova-sous-vide-mcp#<commit-sha>"],
  "env": {
    "ANOVA_TOKEN": "anova-<your-token>"
  }
}
```

Or, after cloning:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/anova-sous-vide-mcp/dist/index.js"],
  "env": {
    "ANOVA_TOKEN": "anova-<your-token>"
  }
}
```

## Tools

| Tool | Purpose |
| --- | --- |
| `list_devices` | Paired APC devices (`cookerId`, name, type) |
| `get_status` | Current temp, target, timer remaining, `timerDone`, `phase`, mode, online/low-water/error, and `recorder: { running, lastSampleAt, cookId }`. `cookerId` is optional when exactly one cooker is paired. |
| `start_cook` | Start a guarded cook; starts the telemetry recorder and stops any prior recorder on that cooker |
| `food_in` | After preheat, stop and immediately restart the active cook at the same target with a fresh `timerSeconds`. Same guards and fresh-status rule as `start_cook`. Keeps the same `cookId` and writes a `food_in` marker. |
| `ensure_recorder` | Restart recording for the active cook if the recorder is not running. Idempotent. |
| `stop_cook` | Stop the current cook and end that cook's recorder |
| `set_unit` | Set display unit to `C` or `F` |
| `wait_until` | Bounded wait for `bath_at_target` or `timer_done` (default 10 min, max 25 min) |
| `get_cook_log` | Samples + events for a cook id or the latest cook; `maxPoints` downsamples; includes `chart.points` |
| `verify_cook` | Structured pass/warn/fail verdict from the cook log |
| `get_cook_report` | One compact report: verdict, dual-unit stats, marker events, and a ≤60-point chart series |
| `export_cook_csv` | CSV of samples for charting in any tool |
| `export_telemetry` | **Experimental.** Thin wrapper for undocumented/unstable `CMD_EXPORT_TELEMETRY`. Date range `YYYY-MM-DD`, max 14 days, start no more than 90 days back. A live Precision Cooker 3.0 returned `RESPONSE` status error / HTTP 500 for every range; those errors are returned as-is. |

Typical flow: `list_devices` → `get_status` → `start_cook` → `wait_until` → later `verify_cook` / `get_cook_log`.

`start_cook` arguments: `cookerId`, `targetTemperature`, `unit` (`C`\|`F`), `timerSeconds`, optional `force`, optional `reason`.

The start command is sent in Celsius after converting the requested unit. Community reports show `CMD_APC_START` in Fahrenheit can be ignored unless the unit was primed first; converting avoids that silent failure.

## Safety design

These checks run in the server:

1. **Food-safety guards.** Timer required. Absolute range about 25–92°C. Maximum 72 hours. Cooks below 130°F / 54.4°C longer than 2.5 hours are rejected. Override only with `force: true` **and** a non-empty `reason`, both written to the audit log.
2. **Fresh status.** `start_cook` refuses unless a successful `get_status` for that cooker happened in the last 60 seconds, and that status showed the device online with no error or low-water state.
3. **Audit log.** Append-only JSONL at `$ANOVA_MCP_DATA_DIR/audit.jsonl` with timestamp, requestId, command, args, optional reason, and result.
4. **Token hygiene.** The token is never logged or returned, including in errors. CI runs gitleaks.
5. **Command matching.** Each command waits for a `RESPONSE` with the same `requestId` (or the id appearing in `processedCommandIds`). On timeout the tool returns `unknown, check status`. `start_cook` is never retried automatically.

This is still not a food-safety system. Use a thermometer, follow time/temperature guidance for the food, and keep the official app alerts as a backup.

## Telemetry design

The MCP server is a short-lived stdio process. Anova also closes websocket connections after 30 minutes of inactivity. A cook can last many hours, so the stdio process cannot be the thing that holds the socket.

**Choice:** `start_cook` writes cook metadata and spawns a detached recorder (`node dist/index.js record ...`). The recorder:

- opens its own websocket
- writes one JSONL sample per `EVENT_APC_STATE` for that cooker
- reconnects if the socket drops
- logs `target_reached`, `timer_started`, `timer_done`, and `stop_requested` as explicit marker events
- stops on `stop_cook`, a new `start_cook` for the same cooker, or after the cooker is idle (`cooking: false` and mode idle)
- does **not** stop on timer start, timer done, holding after the timer, a pause in state updates, or a reconnect
- writes errors and exit reasons to `cooks/<cookId>/recorder.log`

You can also start it yourself with the `record` subcommand. Logs live under:

```text
~/.anova-mcp/
  audit.jsonl
  latest-cook
  cooks/<cookId>/meta.json
  cooks/<cookId>/samples.jsonl
  cooks/<cookId>/events.jsonl
  cooks/<cookId>/recorder.log
```

`get_cook_log` returns `chart: { x: "t", y: ["currentC", "targetC"], points: [...] }` so an assistant can plot temperature over time without reshaping the data.

`get_cook_report` is the assistant-facing summary. It does not require the caller to infer markers from raw samples. When `timer_started` or `timer_done` events are missing, the report fills those markers from the sample stream. Cooks recorded before samples stored `timerRunning` are backfilled from `mode`, `cooking`, and `timerRemainingSeconds`: the timer starts on the first cooking sample whose remaining time is counting down, and it is done when remaining hits 0 or resets to the full timer while the bath is still cooking. Absolute temperatures convert to °F with `× 9/5 + 32`. Overshoot, undershoot, and max deviation are deltas, so their °F values use `× 9/5` only. Shape:

```json
{
  "cookId": "…",
  "unit": "F",
  "verdict": "warn",
  "reasons": ["…"],
  "stats": {
    "startTemp": { "c": 38.89, "f": 102.0 },
    "target": { "c": 48.89, "f": 120.0 },
    "peak": { "c": 51.05, "f": 123.89 },
    "overshoot": { "c": 2.16, "f": 3.89 },
    "undershoot": { "c": 0.0, "f": 0.0 },
    "maxDeviation": { "c": 2.16, "f": 3.89 },
    "timeToTargetSeconds": 25,
    "holdMinutesAtTarget": 6.1,
    "totalDurationSeconds": 390
  },
  "events": [
    { "t": "2026-12-30T20:00:25.000Z", "type": "target_reached" },
    { "t": "2026-12-30T20:00:26.000Z", "type": "timer_started" },
    { "t": "2026-12-30T20:06:30.000Z", "type": "timer_done" },
    { "t": "2026-12-30T20:06:40.000Z", "type": "stop_requested", "detail": "dinner ready" }
  ],
  "chart": {
    "unit": "F",
    "x": "t",
    "y": ["current", "target"],
    "points": [{ "t": "2026-12-30T20:00:00.000Z", "current": 102.0, "target": 120.0 }]
  }
}
```

`chart.points` is library-agnostic: ISO timestamps plus temperatures in the cook's unit. The series is downsampled to at most 60 points and always keeps the first sample, last sample, peak, and the sample nearest each marker event.

A legacy `unexpected_stop` with detail `idle` that occurs after `timer_done` is reported as `legacy_ambiguous_stop`. Older recorders logged the post-timer idle transition that way, and that event does not fail the cook. An idle stop before the timer finishes is still an unexpected stop.

`verify_cook` reports:

- time to reach target
- max deviation from target after arrival
- minutes in the 40–130°F danger zone after the cook started
- gaps in the sample stream
- unexpected stops / reconnects
- optional pasteurization vs Douglas Baldwin tables for poultry, beef, and pork when `food` and `thicknessMm` are provided
- `pass` / `warn` / `fail` with reasons

Pasteurization tables: [A Practical Guide to Sous Vide Cooking](https://douglasbaldwin.com/sous-vide.html), Tables 4.1 and 5.1. Those times assume food starts at 5°C and include come-up time. This check is advisory.

## Agent skill

The repo includes a client-neutral skill at [`skills/sous-vide-cook/SKILL.md`](skills/sous-vide-cook/SKILL.md). It walks an agent through plan, pre-check, explicit start, watch, finish, and report using this server's tools.

To use it:

- **Claude:** add the skill folder to the Claude skills location, or paste `skills/sous-vide-cook/SKILL.md` into the project instructions, and keep the Anova MCP server configured.
- **Cursor:** copy or link `skills/sous-vide-cook/` into the project's skills directory, or attach the skill when asking for a cook.
- **Another agent:** load `SKILL.md` as a skill or system instruction before any cook. The agent still needs the MCP server and `ANOVA_TOKEN`.

The skill never starts a cook without an explicit go in chat.

## Architecture


```mermaid
flowchart LR
  Host["MCP host<br/>Claude / Cursor"] -->|stdio| MCP["MCP server<br/>dist/index.js"]
  MCP -->|tools| Service["CookerService"]
  Service --> Guards["Safety guards<br/>+ 60s status cache"]
  Service --> Audit["audit.jsonl"]
  Service -->|short websocket| Anova["Anova cloud<br/>devices.anovaculinary.io"]
  Service -->|spawn detached| Rec["Recorder process"]
  Rec -->|reconnect + JSONL| Logs["cooks/&lt;id&gt;/samples.jsonl"]
  Rec --> Anova
  Service --> Logs
  Service --> Verify["verify_cook / CSV / chart points"]
```

State payloads differ by generation. A live Precision Cooker 3.0 reports `type: "a7"` and nests telemetry under `payload.state` (`systemInfo`, `state.mode`, `nodes.waterTemperatureSensor`, `nodes.timer`). The connect stream also includes `EVENT_APC_WIFI_LIST` and `EVENT_USER_STATE`. Older `a3` and `a4`/`a5` shapes are parsed too. Captured read-only samples (cooker id replaced) live in `tests/fixtures/sample-messages.json`.

## Development

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
```

Tests use a mocked Anova websocket. They do not need a real cooker or token.

CI runs lint, typecheck, tests, build, and gitleaks on Node 22 and 24.

## License

MIT

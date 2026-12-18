<p align="center"><img src="assets/oppi-logo.svg" alt="oppi logo" width="160"></p>

# oppi

oppi is [Pi](https://github.com/earendil-works/pi) 1.2.0 plus one Pi extension (`extension/oppi.ts`). The extension
overrides Pi's four tools and appends a short guidance section to Pi's native system prompt. Each change comes
from a finding in the Harness Leaderboard trajectories. Pi is installed exactly as the leaderboard installs it,
from the same lockfile (`lock/`).

The model, compaction, reasoning replay, sessions and JSON output all stay Pi's. On the leaderboard, Pi is
already among the cheapest harnesses and replays reasoning, so oppi starts from it and changes only the tools
and the prompt.

## Fork changes

This fork keeps Pi's native system prompt instead of replacing it, so skills, `AGENTS.md` context files,
`SYSTEM.md` / `--system-prompt` / `--append-system-prompt`, Pi documentation, and other active tools
(`codemode`, web/MCP extensions) keep working. The oppi guidance is appended as an addendum. In interactive
sessions it allows asking the user when a blocking ambiguity remains; in non-interactive runs it keeps the
unattended wording. Bash timeouts are mode-aware: no default timeout in interactive runs, 300s default in
non-interactive runs, with `OPPI_BASH_TIMEOUT` overriding both (`0` / `off` disables). Bash also declares the
same `outputSchema` as Pi's built-in bash, so `codemode` calls receive structured values instead of text. The
four tool overrides and all output/argument improvements are unchanged.

## What changes, and why

| finding (leaderboard trajectories) | Pi 1.2.0 | oppi |
|---|---|---|
| Harnesses that kill background processes fail service tasks: openclaw passes 0–6% vs 45–87% for other harnesses; deepseek-harness `nohup` 2/49 vs `setsid` 19/20 | On timeout, kills the whole process group, background jobs included. A server started with `&` and no redirect dies of SIGPIPE once the call returns (tests: `bg_server_no_redirect`, `timeout_keeps_bg`) | Output goes to a file, not a pipe. On timeout, SIGINT goes to the group, which background jobs ignore, then only what is left of the foreground gets SIGKILL. Servers survive in both tests |
| Commands with no time limit eat the budget: one pi `tesseract` call used 1,641 of 1,800 s | No default timeout | 300 s default in non-interactive runs, no default timeout in interactive runs (`OPPI_BASH_TIMEOUT` overrides; `0`/`off` disables), stated in the tool description and the result. On timeout the result says what happened and how to get more time or use the background |
| Truncation side matters: last error in the tail in 66% of long outputs, first error in the head in 33% | Keeps only the last 2,000 lines / 50 KB | Keeps 1/3 head and 2/3 tail of 12,000 chars, cut on line boundaries. The marker gives counts, the saved full-output path, and `grep -n` / `sed -n` hints |
| Progress bars waste tokens | Every `\r` frame is kept | Each line keeps only the text after its last `\r` |
| Images without filenames make the model guess which image is which | `Read image file [image/png]` | `Image /app/chart.png [image/png]` |
| A bare "success" after an edit leads to re-reads (15–27% vs 9–12% when a diff is returned) | `Successfully replaced 2 block(s) in m.py.` | The changed lines with line numbers (pi's own diff, capped at 3,000 chars) |
| Multi-edit saves calls (pi and openclaw ≈1.6 edits per call) | `edits[]` | Kept, with a shorter schema and a prompt line asking for one call per file |
| Silent or vague argument errors (qwen-code `read_file {"path"}` → `""`) | Rejects `file_path`, `cmd`, `old_string`, `timeoutSeconds` (ignored silently) | Accepts these aliases. A missing argument is reported with every parameter the tool takes |
| Fixed overhead per call drives cost (pi 2.0k tokens vs 5.6–21.8k) | System prompt + tools ≈ 1,480 tokens (includes a Pi-documentation block) | ≈ 820 tokens |
| Instructions that override the task (kimi-code's date reminder) | — | The prompt says to prefer the task's own facts (dates, versions, paths, data). No date injection, no web tools |
| Persona chatter or questions to a user who isn't there | — | "No one will answer questions: work until the task is fully done, verify, then summarise." |
| Tools the model doesn't have (codex `apply_patch`) | Prompt says "you may have access to other custom tools" | The prompt lists exactly the four tools |
| Streamed tool updates can blow the sandbox's 64 MiB output cap (the leaderboard's oh-my-pi note) | `tool_execution_update` events on every output chunk | No streamed updates |

Kept from Pi: reasoning replay (never dropped), sessions and compaction, the read tool's limits and its
text-only notice (`[Current model does not support images…]`), and the edit matching and errors.

## Use

```bash
cd lock && npm ci --ignore-scripts && cd ..     # Pi 1.2.0 from the leaderboard's lockfile
bin/oppi --print "fix the failing test"         # any pi flag works; it is pi --extension extension/oppi.ts
```

### As a Pi package

oppi is also a Pi package (`package.json`, `pi.extensions`), so an existing Pi install can load it:

```bash
pi -e git:github.com/bgtendtofree/oppi          # one run, nothing saved
pi install --local git:github.com/bgtendtofree/oppi   # this project only (.pi/settings.json)
pi install git:github.com/bgtendtofree/oppi      # personal/global install
```

This fork no longer replaces Pi's system prompt, but it still overrides the four default tools globally once
installed. Use `-e` or `--local` to try it first; a global install affects every Pi session. Pi's own packages
are `peerDependencies` (`"*"`): Pi provides them to extensions.

Settings (environment): `OPPI_BASH_TIMEOUT` (seconds; `0`/`off` disables; when unset: 300s in
non-interactive runs, no timeout in interactive runs), `OPPI_MAX_OUTPUT_CHARS` (default 12000),
`OPPI_OUTPUT_DIR` (default `/tmp/oppi-output`).

### Harbor

```bash
PYTHONPATH=/path/to/oppi harbor run --agent-import-path oppi_harbor:Oppi -m openai/<model> \
  --ak model_api=openai-completions --ae OPENAI_BASE_URL=... --ae OPENAI_API_KEY=... -p <tasks>
```

`oppi_harbor:Oppi` is Harbor's Pi adapter with the lockfile install and the extension.
`oppi_harbor:PiLocked` is the same install without the extension, the baseline used in the tests.
`HLB_CONTEXT_WINDOW`, `HLB_MAX_OUTPUT_TOKENS` and `HLB_INPUT_MODALITIES` (agent env) set the model entry,
as on the leaderboard.

### Harness Leaderboard

`integrations/hlb/oppi.patch` registers oppi as a hidden harness (`released: false`):
- `hlb/data/oppi.ts`: the extension.
- `HFOppi` in `hlb/harbor_ext/agents.py`: `HFPi`, plus the upload and `--extension`.
- `"oppi": _pi` in `hlb/wiring.py`.
- Entries in `harnesses.json` and `harness_settings.json`, the regenerated `docs/harness-settings.md`, and oppi added to the harness tests.

The leaderboard's own tests pass with the patch applied. See `integrations/hlb/README.md`.

## Tests

- `tests/scenarios.py`: drives the same scripted tool calls through pi and oppi in a Linux container
  (`tests/docker/Dockerfile`, Pi from the lock) against `tests/mock_llm.py`, and prints what the model saw.
- `tests/harbor/`: Harbor job configs for pi vs oppi on TB-Lite tasks against a local model, plus results.

# DST-Moon local-AI operating guide

How the harness behaves around a local llama.cpp model, what the numbers
mean, and what the 2026-10-31 audit measured on the real rig. Companion to
`Docs/HANDOFF.md` (state separation) and `profile/cordis.patch.yml` (the
config source of truth).

## The telemetry stack (what you see and where it comes from)

llama.cpp reports `usage.prompt_tokens_details.cached_tokens` on every
request (build b12002 on this rig). The pi-ai openai-completions adapter
maps it exactly the way we need:

```
input      = prompt_tokens − cached_tokens        (uncached prefill)
cacheRead  = cached_tokens                        (KV cache hits)
cacheWrite = 0                                    (llama.cpp has no write tier)
```

That flows through dsh-llm → the session log (`data.usage.cacheReadTokens`)
→ the TUI channel, with zero engine forks. Surfaces:

| Surface | Field | Reads |
|---|---|---|
| Status line | `cache 94.0%` | last request's `cacheRead / (input+cacheRead+cacheWrite)` |
| Status line | `38 tps` | decode rate, first token → settle (plain, single color) |
| Info panel | `First tok` | TTFT: first stream delta minus the step's start (`940ms` / `2.4s` / `1m04s`); ≥30s appends `(warm-up? first request takes 1-2 min)` |
| Info panel | `Prefill` | effective prompt-processing rate: whole prompt ÷ TTFT (`2100 tok/s`) |
| Info panel | `Cache hit` | same as the status-line cache field |

Reading a slow turn: low cache % + slow prefill = prefix miss (something
rewrote early context, or the server restarted); high cache % + slow first
token = warm-up after a fresh model load; fast prefill + low tps = the
model is thinking (reasoning tokens), not the harness.

TTFT anchor: `step.start` carries no timestamp, so the projector anchors on
the previous timed event (the user message for a turn's first call, the
tool result for later steps) — the closest durable approximation to request
dispatch, and it stays correct on replay.

## Per-alias context windows

`DSH_LLAMA_CTX` (`alias:ctx` pipe pairs) is filled by the launchers in two
steps. First from the LIVE server: `/v1/models` on the Strata servers
reports the real window (`max_model_len` / `context_length` /
`meta.n_ctx`), which is the only authority that can tell the 131k and 262k
Strata bats apart — they launch different `--config` JSONs but serve the
SAME model id (`qwen4-35b-a3b-gsq-rco-iq3_xxs`). Then from the rig's
`C:\Code\Ai_Model\start-*.bat` files for whatever the live payload did not
report: `--alias X` + `-c`/`--ctx-size`, or a Strata `--config` JSON
(`model_name` + `args --max-context`), with banner echo/rem lines skipped
(Bonsai's "raise -c to 65536" note is text, not the launch). The profile
attaches `contextWindow` per catalog entry, so the context bar, pressure
warnings and compaction trigger all follow the loaded model — Bonsai-27B
declares 32768, the Strata/262k models 262144 (or 131072 when the 131k
config is loaded). The route-level `defaultContextWindow: 131072` only
applies when no window is known (server down at launch, bats unreadable) —
deliberate: quality on these finetunes rots past ~80-150k regardless of
what the KV holds.

Roster (2026-12-08): `start-qwen4-35b-a3b-SC117-Strata-q4ple-131k.bat` /
`-262k.bat` / `-32k.bat` (Strata q4_lite engine, `--config
strata-qwen4-sc117-*.json`, port 8080), `start-bonsai2.5-27b-uncen-32k.bat`
(llama.cpp, `--alias Bonsai-2.5-27B-uncen -c 32768`),
`start-occamy35b-ablit-APEXMiniPlus-262k.bat` (llama.cpp,
`--alias Occamy-35B -c 262144`).

Cross-session cache is real on this rig: the 2026-10-31 01:33 session's
FIRST request served 9,463 of 12,402 prompt tokens from leftover KV cache
(76% hit) because system prompt + tool schemas + injections are
byte-identical across sessions. Corollary: changing the preset, tools or
system prompt invalidates that warm start.

## Prefix-cache audit (measured, not assumed)

`python scripts/analyze_session.py` (or `--all`) reads the engine session
logs and reports, per session: the hello budget (first request's exact
prompt tokens), every request's cache split, non-user injections, title
LLM requests, and whether the reconstructed message surface stayed
append-only between requests.

Findings on the three pre-liangshen Qwen sessions (2026-10-30/31):

- Surface is append-only in practice: the three boot injections
  (runtime-context, skill-catalog, time-context) appear ONCE at the start;
  follow-up requests hit 99.6-99.9% cache with 19-47 uncached tokens.
  time-context was a QUALITY problem (the model obeyed it literally), not
  a cache problem — liangshen fixed the rambling, cache was never broken.
- Hello budget with the DEFAULT preset: **12.3-12.4k prompt tokens**.
  liangshen sessions should land lower (no time-context block, leaner tool
  face); the analyzer is the regression gate — run it after any preset or
  plugin change and compare the first line.
- `session/title-llm-request` fires once per session (first prompt): a
  SEPARATE llama.cpp request sharing almost no prefix, so on the
  single-slot server it evicts the conversation KV once, at the cheapest
  possible moment (right after hello). Leave it.

## Compaction & sampling

`compaction-basic` triggers at `floor(min(W × thresholdRatio, W − O −
headroomTokens))`. Two things made Moon compact at ~50% of a 131k window:
the engine's default `headroomTokens` is **65,536** — exactly half of
131,072 — so the min() always picked the headroom term; and the profile's
`thresholdRatio` never applied because the dsh-tui patch DISABLES the host
`compaction-basic` row (the active preset mounts its own copy with package
defaults). The LIVE knobs therefore sit in
`vendor/dsh-tui/presets/liangshen/agent.cordis.yml`: Moon's fork sets
`thresholdRatio: 0.85`, `retainRatio: 0.16`, `headroomTokens: 4096` on the
preset's row. The profile mirrors those values with a comment marking its
host row inert. With `headroomTokens: 4096` the ratio binds, so compaction
starts at 85% of whatever window is declared — 111,411 tokens on 131k,
222,822 on 262k, 27,852 on Bonsai/32k. `O` is the routed request's output
reservation; the pi-ai route reports none (the route `defaultMaxTokens`
shapes requests but is not exposed as adapter model info), so `O = 0`.

`retainRatio: 0.16` keeps the newest 16% of the window verbatim after a
condense (the summary replaces the rest). Tune per model with
`modelPolicies` if one alias needs different behavior; raising
`thresholdRatio` to 0.9 compacts later but leaves under 10% of the window
for the reply (13,107 tokens on 131k) — with xhigh thinking, 0.85 is the
safer ceiling. A 32k window at 85% has only ~4.9k tokens left for the
reply, so small-context aliases are inherently tight.

Sampling (temperature/top-p) is NOT profile-exposable today: dsh-llm's
`LlmCallControls.temperature` exists call-level, but no config surface
feeds it from a cordis profile. Flip-ready only in the sense that the
engine seam exists; wiring it means an engine-fork row like the
agent-team tarballs.

## Server-down UX

A connection failure on the `llama-local` route renders as
`turn error · llama.cpp unreachable at 127.0.0.1:8080 — start a start-*.bat
(Ai_Model), then re-send` instead of the raw `fetch failed`. Timeouts are
deliberately NOT matched — a slow-but-up server must not read as down.
Matcher: `src/channel/projection.ts` `localServerFailureHint`, gated on
provider `llama-local`.

## Streaming tool-call progress (long writes)

A slow local model can spend many minutes emitting one `write` call, and
the call itself only starts once its JSON arguments are complete — so the
transcript used to be blank for the entire generation (measured on a real
session: an 11.5-minute step, 50,949 bytes of arguments). Moon now shows a
provisional card from the FIRST `tool-args` stream delta:

- `Write C:\...\file.py` — the decoded target path from the partial JSON;
- `Creating file… 12.4k chars · 305 lines · 3m 12s` — the decoded body's
  size/line count and the generation clock, repainted at most once a
  second (the model keeps streaming between repaints);
- the newest lines of the file body (5 collapsed, 8 fullscreen, the whole
  retained tail when expanded).

The real `tool.call` reuses the same row (execution clock restarts, the
generation preview retires), and `tool.result` settles it normally. The
card is display-only: the file is not written until the call executes.
Aborted turns/attempts, question/subagent/todo calls and replays never
leave a phantom card. Gate:
`node --import tsx/esm scripts/verify-tool-stream-card.ts` (28 checks).

## HTML preview & UI tests (`html_preview`)

The local model can render and drive a local HTML file instead of guessing
how it looks. One tool — deliberately not Playwright MCP, whose dozens of
tools and large schemas would dominate the first-hello budget:

- renders in the installed Chrome/Edge through `playwright-core` (no
  browser download) on a loopback static origin, so ES modules, fetch and
  relative assets work;
- reports page errors, console errors/output, 404s, broken images,
  horizontal overflow, dialogs and visible text, and saves a screenshot
  under `~/.dst-moon/previews/`;
- runs an `actions` array before the report/screenshot: click, fill, type,
  hover, check, uncheck, select, press (document-level when no selector),
  drag, scroll (into view or dx/dy), wait, wait_for, wait_idle, screenshot,
  evaluate, assert (visible/checked/text/value/count/url). The first
  failing step stops the run and keeps the screenshot.

Typical call after writing `index.html`:

```json
{ "file_path": "C:/path/index.html",
  "actions": [
    { "type": "fill", "selector": "#name", "value": "Ada" },
    { "type": "click", "selector": "#save" },
    { "type": "assert", "selector": "#status", "text": "Saved Ada" },
    { "type": "hover", "selector": "#menu" },
    { "type": "scroll", "dy": 600 },
    { "type": "evaluate", "script": "({ overflow: document.documentElement.scrollWidth > innerWidth })" }
  ] }
```

Probes: `node probe-html-preview.mjs` and `node probe-inject-guard.mjs`
(run inside `plugins/dst-moon-agent-tools`).

## State isolation (post-2026-10-31)

DST-Comet moved to `~/.dsh-tui-comet` (pinned by its launchers via
`DSH_TUI_STATE_DIR`). DST-Moon's `paths.ts` honors the same variable as
its second override (`DSH_TUI_DATA_DIR` first for tests, then
`DSH_TUI_STATE_DIR`, then the `~/.dst-moon` default) and both dstm
launchers export the pin explicitly — a rebase that restores the upstream
`~/.dsh-tui` default still lands in Moon's own dir. Neither fork can touch
the other's settings, theme, mount ledger or prompt history.

## Tool-call stress test (run when a model is up)

The one live item not covered by offline verification: how the agent loop
copes with a local model emitting 3+ batched tool calls and mangled JSON
args (CometStream's history says this is THE local-model failure mode).
With a model running:

```
dsh --profile dst-moon headless --json "In this directory, using ONE batch
of tool calls: (1) list the files, (2) read package.json and report the
name field, (3) run node -e \"console.log(6*7)\" and report the output."
python scripts/analyze_session.py        # then check the cache/injection rows
```

What to look for in the `--json` events / session log: all three calls in
one assistant step (batch OK), per-call results even if one arg is invalid
(no whole-batch abort), and a repair retry rather than a dead turn after a
malformed-args result. If the model mangles args and the turn dies, the
fix belongs in an argument-repair layer — note the model + quirk here.

## Verification

- `node --import tsx/esm scripts/verify-local-telemetry.tsx` — 18 checks:
  formatTtft ladder, hint matcher gates, InfoPanel row rendering
  (settled / warm-up / empty states).
- `node --import tsx/esm scripts/verify-tool-stream-card.ts` — 28 checks:
  the streaming tool-card ledger (creation, throttle, escapes, parallel
  calls, adoption/result, cleanup paths, rendered card, DSH frame path).
- `node plugins/dst-moon-agent-tools/probe-html-preview.mjs` — 4 probes:
  broken/clean render, the full action set (fill, click, type, hover,
  check, select, drag, document key, scroll, step screenshot, navigation,
  URL assert), dialog dismiss/accept, failing step.
- `node plugins/dst-moon-agent-tools/probe-inject-guard.mjs` — the three
  agent tools register through a guarded cordis realm.
- `node --import tsx/esm scripts/verify-moon-transcript.tsx` — transcript
  regression (33 checks) still green after the projection changes.
- `python scripts/analyze_session.py` — the live-data audit above.

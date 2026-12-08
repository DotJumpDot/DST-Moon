# Changelog

One line per meaningful change, newest first. Format:
`YYYY-MM-DD — what`. A bigger pass may take a short indented bullet
list under its date line. Entries mirror the commit log; commits
themselves follow the style in `AGENTS.md`.

- 2026-12-08 — Fix: auto-compaction started at ~50% of the context window
  (user report: on a 131k model it compacted around 60-70k). Two causes:
  `compaction-basic` triggers at `min(W × thresholdRatio, W − O −
  headroomTokens)` with an engine default `headroomTokens` of 65,536 —
  exactly half of 131,072 — so the headroom term always won; and the
  profile's `thresholdRatio` never applied anyway, because the host row is
  disabled and the ACTIVE liangshen preset mounts its own compaction-basic
  with package defaults. The preset's row now sets `thresholdRatio: 0.85`,
  `headroomTokens: 4096`, `retainRatio: 0.16`, so the ratio binds at 85%
  of every declared window (111,411 tokens on 131k, 222,822 on 262k,
  27,852 on 32k) instead of a flat ~50% (`O` is 0 — the pi-ai route does
  not expose its `defaultMaxTokens` as adapter model info). The installed
  preset copy was updated in place; new sessions after a Moon restart use
  it.
- 2026-12-08 — Fix: Moon detects the Strata Qwen4 bats (user report: the
  new `start-qwen4-35b-a3b-SC117-Strata-q4ple-131k.bat` / `-262k.bat`
  were not picked up). Those bats launch `serve\server.py --engine strata
  --config <json>` — no `--alias`, no `-c` — so the old launcher parser
  found nothing and the catalog fell back to the 131072 default (the 262k
  server would have shown half its window). The launchers now read each
  model's window from the LIVE `/v1/models` payload first
  (`max_model_len`/`context_length`/`meta.n_ctx` — the two Strata bats
  serve the SAME model id, so only the live payload can tell 131072 from
  262144 apart), then fall back to the bat scan, which now also skips
  banner echo/rem lines (Bonsai's "raise -c to 65536" note broke the old
  scan — only Occamy was ever detected) and reads a Strata `--config`
  JSON (`model_name` + `args --max-context`). One node probe emits both
  env vars; installed `%APPDATA%\npm\dstm.cmd` synced.
- 2026-12-05 — HTML/UI testing for the local model (user ask: the agent had
  to guess how a page looks, and the session fell back to static HTML
  parsing). New Moon-only `html_preview` tool in `@dst-moon/agent-tools`:
  renders a local HTML file in the installed Chrome/Edge through
  `playwright-core` (no browser download, no MCP), serves the file's
  directory over a loopback static server so ES modules, fetch and relative
  assets behave like production, and reports page errors, console
  errors/output, 404s, broken images, horizontal overflow, title and visible
  text plus a screenshot path. One small schema (~0.9k tokens) instead of
  Playwright MCP's dozens of tools; actions cover
  click/fill/type/hover/check/uncheck/select/press (document keys too)/
  drag/scroll (into view or dx/dy)/wait/wait_for/wait_idle/screenshot/
  evaluate/assert (visible/checked/text/value/count/url), with
  alert/confirm/prompt handling. New `probe-html-preview.mjs` covers broken
  pages, the full interaction set, dialogs and a failing step;
  `probe-inject-guard.mjs` now expects all three tools.
- 2026-12-05 — Local-model long writes stream progress into the transcript
  (user report: a 1000+ line `write` left Moon blank for minutes). The
  projector opens a provisional tool card on the FIRST `tool-args` stream
  delta — the real `tool.call` only executes after its JSON arguments are
  complete — showing the decoded target path (`Write C:\...\file.py`), a
  localized `Creating file… 12.4k chars · 305 lines · 3m 12s` line and a
  bounded live tail of the file body, repainted at most once a second. The
  real call adopts the same row (no duplicate card, execution clock
  restarts, generation preview retired); `tool.result` settles normally.
  Abandoned attempts, turn ends, question-presented calls and replays drop
  the provisional row. New gate scripts/verify-tool-stream-card.ts (28
  checks, incl. the real DSH frame translator); the two projection-golden
  fixtures that stream tool-call deltas gained a documented live-difference
  rule (live-only row; replay renders settled calls).
- 2026-12-05 — Test: verify-tool-live-output's Chat backdrop opts out of
  Moon's one-line tool cards (`oneLineToolCards: false`), so its settled-card
  assertion can inspect the result body again — 68/68 (was 64 passed + 4
  pre-existing failures on the untouched tree too).
- 2026-12-05 — Fix: launchers dropped every env pin before dsh started.
  `dstm.cmd` ran `setlocal` and then `@dsh` (batch-to-batch transfer); the
  npm `dsh.cmd` shim's own `endlocal` popped the launcher's frame and
  restored the environment from before the launcher's `set` lines — so
  `DSH_LLAMA_MODELS` / `DSH_LLAMA_CTX` (model label + per-alias window),
  `DSH_TUI_STATE_DIR` and `DSH_TUI_SESSION_ROOT` never reached dsh.
  Symptoms: Moon showed the `Qwen36-35B-ablit` fallback alias with a 131k
  window while the live server was `Qwen4-35B-A3B-256k` at 262k, and
  sessions landed in `~/.dsh/sessions` instead of `~/.dst-moon/sessions`.
  One-word fix: `call dsh --profile dst-moon` (installed shim synced; the
  bash `dstm` already used `exec`). DST-Comet's `dstc.cmd` and DST-Star's
  `dsts.cmd` carry the same pattern and need the same `call`.
- 2026-12-05 — Fix: Moon boots on dsh 0.2.2-rc.1 again (three stacked
  faults). The launcher died before the TUI with `send_message is already
  registered`, `workflow-worker-thread is incompatible`, and
  `liangshen-plugins reaches an incompatible plugin`. (1) The profile held
  real second copies of host core packages (dsh-tools/dsh-scope/
  dsh-invariants/…), so per-agent tool scopes collapsed into the global
  registry and the Team plugin plus host subagent-control both registered
  `send_message`; scripts/restore-junctions.mjs now junctions every
  host-shipped @deepseek-ai package (and the liangshen preset's plugins,
  which autoInstallPeers=false never installs), and install-fork.bat runs
  it after every install. (2) The liangshen preset mounted host
  tool-subagent-control + list-agents rows beside the Team stack —
  disabled in the fork; the Team tool plugin owns those names. (3) A stale
  0.1.0-rc.6 npx link farm at ~/.dsh/profiles/node_modules made the preset
  resolve ancient plugins and deny the whole include; its
  workflow-worker-thread link is renamed out of resolution, and a global
  @deepseek-harness-tui/dsh-tui@0.19.0 that shadowed every profile's own
  0.20.0 bundle patch was uninstalled. Also dropped the obsolete
  tool-subagent-list-agents disable row (no dsh-base row on 0.2.2-rc.1).
  Verified: dump-config exit 0 with zero stderr; PTY boot renders dsh-tui
  v0.20.0 + DSH 0.2.2-rc.1 + liangshen with no duplicate/never-started
  tools; Comet and Star still boot after the global-TUI removal.
- 2026-11-02 — Fix: splash font pinned to bold. The "twisted/deformed"
  splash glyphs were upstream's date-rotated splash font
  (dsh-tui.splashFont: daily default) — Nov 1-2 land on the stencil
  cutout face. Profile row + the data dir's settings user layer
  (~/.dst-moon/settings.json, which held an explicit "daily") both pin
  `bold` now; Star got the same fix the same day.
- 2026-10-31 — Local-AI pass 2: telemetry, per-alias windows, crash/isolation
  twins (user ask: "do all of that" minus the thinking-token counter).
  Info panel gains First tok (TTFT) + Prefill rows fed by a new lastTimings
  projection (cache % already rode llama.cpp cached_tokens — verified in the
  session logs, 99.6-99.9% hits on follow-ups); a llama-local connection
  failure now renders "start a start-*.bat, then re-send" instead of raw
  `fetch failed`; launchers parse the Ai_Model bats (--alias/-c) so each
  alias declares its real contextWindow (bonsai 32768, others 262144);
  compaction-basic pinned at engine defaults (0.8/0.16) flip-ready in the
  profile; comet's 2026-10-30 heightOf sparse-row crash ported to Moon and
  the DSH_TUI_STATE_DIR launcher pin mirrored so Comet (~/.dsh-tui-comet)
  and Moon (~/.dst-moon) can never share TUI state. New tooling:
  scripts/analyze_session.py (hello budget 12.4k on the default preset,
  append-only prefix, one title-LLM cache eviction per session) and
  verify-local-telemetry.tsx (18 checks). Details: Docs/LOCAL-AI.md.
- 2026-10-31 — Model name follows the running alias + liangshen preset
  (user reports): TUI row `model` now resolves from DSH_LLAMA_MODELS at
  boot (llama.cpp ignores the model field, so sessions worked while the
  display stayed pinned to Qwen36-35B-ablit); `preset: liangshen` replaces
  the harness default preset, whose time-context plugin injected a
  per-turn "Time sampled... / Browser time zone: unavailable. Ask the user
  to clarify..." user-message block that the local model read literally and
  rambled about on every hello (session-log verified, source.kind
  time-context; Comet sessions show the same injection).
- 2026-10-31 — Route models fixed to a real list (Fix): pi-ai refuses a
  hand-declared route with no models at boot ("resolves no models"), so the
  launchers now probe GET /v1/models and pass the running aliases in
  DSH_LLAMA_MODELS; the profile materializes the list from that via !!js
  (fallback: the first-run default alias). Installer pnpm-installs the
  agent-tools plugin deps (link: target had no node_modules).
- 2026-10-30 — Onboarding wizard skipped on Moon (user ask): the first-run
  wizard assumes DEEPSEEK_API_KEY and the cloud catalog; shouldOfferOnboarding
  now answers false unless DSH_TUI_ONBOARDING=1.
- 2026-10-30 — Running-model auto-detect (user ask): profile drops the
  hardcoded model list (pi-ai live-discovery of GET /v1/models), and
  validateModelRoute adopts the first running alias for a local route whose
  pin is not loaded instead of falling back to the cloud default; /model
  lists everything the server serves.
- 2026-10-30 — Status bar TPS made a plain single-color number (user pref):
  gauge + sparkline removed from the status line, InfoPanel tps row loses
  the green/yellow/red speed ladder; renderers stay in StatusMetrics.
- 2026-10-30 — Moon theme re-tuned to the full gold family (user pref):
  every role pink-night paints pink is now gold/amber/bronze — warm ivory
  text #F2EDE2 on warm night neutrals, no light-blue mix; classic pastel
  method pills and functional escapes kept, pink-night-style.
- 2026-10-30 — Forked from DST-Comet into DST-Moon: copied vendor/dsh-tui,
  engine (renamed `-moon.1`), plugins (`@dst-moon/agent-tools`), bin
  (dstm), scripts, assets, Docs; dropped Advice/, orchestra/, Constellation
  wiring; own profile `dst-moon` (local llama.cpp provider, workspace-write
  sandbox); moon theme replaces comet; own data dir `~/.dst-moon`.
- 2026-10-26 — Base project scaffold: README, AGENTS.md (house rules +
  commit & push style contract), CHANGELOG, `Docs/` starter set (index,
  architecture, how-to-run, plan notes, handoff), .gitignore; initial
  commit made in the house style via `git commit -F`.

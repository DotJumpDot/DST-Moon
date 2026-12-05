# Handoff

Pick-up-where-we-left-off notes. Update at the end of every session that
changes state a stranger (or future-you) would trip over.

## dsh 0.2.2-rc.1 boot repair (2026-12-05)

Moon stopped booting after the family moved the host to 0.2.2-rc.1. Three
faults stacked; all are fixed and re-verified, but the environment steps
are easy to lose, so keep this list:

1. **Host single-instance junctions are load-bearing.** dsh services are
   process singletons. pnpm re-materializes the host's packages as second
   copies into the profile; a duplicate dsh-tools/dsh-scope makes per-agent
   tool scopes collapse into the global registry, and two plugins
   registering the same tool name abort agent creation. The profile's
   `@deepseek-ai/*` packages must be junctions to
   `<npm root -g>/@deepseek-ai/dsh/node_modules/@deepseek-ai/*` — run
   `node scripts/restore-junctions.mjs --profile dst-moon` after EVERY
   `dsh plugin add` / reinstall. The installer now does this itself.
   Junction set includes the liangshen preset's plugins, which
   `autoInstallPeers=false` never installs (persona, tool-*, terminal,
   compaction, workflow-ptc, …).
2. **liangshen vs the Team stack.** The fork's liangshen preset disables
   the host `tool-subagent-control` and `tool-subagent-list-agents` rows —
   the Agent Teams bundle owns `send_message` / `list_agents` /
   `interrupt_agent`. Do not re-enable them; the Team plugin registers
   them agent-scoped.
3. **Stale shared link farm.** `~/.dsh/profiles/node_modules` is a
   0.1.0-rc.6 npx-cache link farm from Aug 15 that sits on every profile's
   module-resolution path. It made liangshen resolve ancient plugins; its
   `dsh-workflow-worker-thread` symlink is renamed to
   `…worker-thread.stale-link` so the compatibility preflight stops
   denying the whole preset (the preset's own ptc check now picks the
   host's workflow-ptc). Do not restore that name.
4. **No global dsh-TUI.** A global
   `@deepseek-harness-tui/dsh-tui@0.19.0` was shadowing each profile's own
   0.20.0 bundle patch during composition (the per-profile patch files were
   silently ignored). It is uninstalled; each profile now composes with its
   own fork package. Comet and Star were re-booted after the removal — both
   still start (their own patch files now print their known cosmetic
   `patch: entry … not found` lines for rows that moved on 0.2.2-rc.1;
   harmless).

5. **Launchers must `call dsh`, not `@dsh`.** `dstm.cmd` runs `setlocal`
   and then invokes the npm `dsh.cmd` shim. Without `call`, control
   transfers to that batch; its own `endlocal` pops the launcher's
   setlocal frame and restores the pre-launcher environment — silently
   dropping `DSH_LLAMA_MODELS`, `DSH_LLAMA_CTX`, `DSH_TUI_STATE_DIR` and
   `DSH_TUI_SESSION_ROOT`. The model row then shows the `Qwen36` fallback
   with a 131k window, and sessions land in `~/.dsh/sessions`. Fixed with
   `call dsh --profile dst-moon %ARGS%` (2026-12-05). The bash `dstm`
   already used `exec dsh`, which is correct. DST-Comet's `dstc.cmd` and
   DST-Star's `dsts.cmd` still use `@dsh` and need the same one-word fix.

Verified state: `dsh --profile dst-moon --dump-config` → exit 0, empty
stderr; PTY boot renders dsh-tui v0.20.0 + DSH 0.2.2-rc.1 + `liangshen` at
the model row with no duplicate-tool or never-started errors; a launcher
boot with the Qwen4 server up records `allowedModels: Qwen4-35B-A3B-256k`
and writes the session under `~/.dst-moon/sessions`.

## Streaming tool-call progress (2026-12-05, Moon only)

A local model can take many minutes to emit one `write` call; the call
executes only after its JSON arguments are complete, so the transcript
used to be empty for the whole generation (measured: an 11.5-minute step
that produced a 50,949-byte `write`). The projector now opens a
provisional tool card on the FIRST `tool-args` stream delta:

- header: the decoded target path (`Write C:\...\file.py`);
- body: `Creating file… 12.4k chars · 305 lines · 3m 12s` (localized,
  plural line count) plus a bounded live tail of the decoded file body —
  at most 5 lines collapsed, 8 fullscreen, all when expanded;
- repaint: at most once a second (`TOOL_STREAM_PUBLISH_MS`); the partial
  JSON is decoded with a tolerant prefix reader (`\"`, `\n`, `\uXXXX`,
  escapes split across deltas), and nothing is written to disk until the
  real call executes.

The real `tool.call` adopts the SAME row (no duplicate card, no doubled
active-tool count, execution clock restarted, generation preview retired);
`tool.result` settles it like any other card. Cleanup: abandoned attempts
and turn ends drop the row, question/subagent/todo calls drop it when the
other surface takes over, replay never creates it, and a reattach delta
for a call whose real card already exists is ignored.

Moon-only by construction: the change lives in this repo's
`vendor/dsh-tui` copy. DST-Comet and DST-Star have their own fork trees
and were not rebuilt — do not port this by copying profile files; port the
source if the siblings ever want it.

Gate: `node --import tsx/esm scripts/verify-tool-stream-card.ts` (28
checks, including the real DSH `AssistantStreamFrame` translator and a
rendered-card probe). The projection goldens gained a scoped,
documented live-difference rule for the two fixtures that stream
tool-call deltas without executing them (live opens the provisional row;
replay renders only settled calls).

## HTML preview / UI test tool (2026-12-05, Moon only)

The local model could not verify rendered HTML; the Qwen4 session tried
Playwright through bash, then fell back to static HTML parsing. Moon now
ships one model-facing tool, `html_preview`, in `@dst-moon/agent-tools`:

- **Render**: local HTML file in the installed Chrome/Edge via
  `playwright-core` (no browser download). The file's directory is served
  on a loopback static origin, so ES modules, `fetch` and relative assets
  behave as they would in production.
- **Report**: uncaught page errors, console errors/output, 404s and failed
  requests, broken images, horizontal overflow with the offending elements,
  dialogs (dismissed by default; `accept_dialogs: true` accepts), title and
  a visible-text sample. A screenshot lands in `~/.dst-moon/previews/`
  (override `DSH_HTML_PREVIEW_DIR`; browser override
  `DSH_HTML_PREVIEW_BROWSER`).
- **Drive**: an `actions` array runs in order and stops at the first
  failure — click, fill, type (real keystrokes), hover, check/uncheck,
  select, press (selector or document-level key), drag, scroll (selector
  into view, or dx/dy), wait, wait_for, wait_idle, screenshot (step PNG),
  evaluate (expression or arrow function; JSON result reported) and assert
  (visible/checked/text/value/count/url).
- **Why not Playwright MCP**: its dozens of tools and large schemas would
  dominate a local model's first-hello budget (the whole point of Moon's
  no-MCP profile). This is one tool (~0.9k schema tokens) with the same
  useful surface for static pages.

Probes: `node probe-html-preview.mjs` (broken/clean pages, full action set,
dialogs, failing step) and `node probe-inject-guard.mjs` (registration
under the guarded agent realm). The plugin is link-installed into the
`dst-moon` profile, so a Moon restart picks the tool up; the sibling repos
are untouched.

## Where we are (2026-10-31, pass 2)

- Local-AI pass 2 landed: TTFT/prefill telemetry (Info panel), server-down
  error hint, per-alias context windows from the Ai_Model bats, compaction
  pinned flip-ready, comet's heightOf crash ported, `DSH_TUI_STATE_DIR`
  launcher pin mirrored. See `Docs/LOCAL-AI.md` — it is the operating
  guide and holds the audit numbers (hello budget 12.4k default preset,
  99%+ follow-up cache hits, one title-LLM cache eviction per session).
- State separation is now symmetric: Comet owns `~/.dsh-tui-comet` (its
  launchers pin it), Moon owns `~/.dst-moon` (paths.ts default + both dstm
  launchers export the pin). Neither can touch the other. A THIRD dsh-tui
  fork would get the upstream `~/.dsh-tui` and also collide with nothing.
- Still open: live tool-call stress test against a running model (batched
  calls + mangled args) — offline pieces verified, the live run needs the
  server up. Sampling knobs are engine-side unwired (documented in
  LOCAL-AI.md).

## Where we were (2026-10-30)

- Phase 1 complete: fork from DST-Comet landed, moon theme in, `dst-moon`
  profile installed and verified via `dsh --profile dst-moon --dump-config`
  (llama-local provider, workspace-write sandbox, zero MCP rows).
- NOT yet done: a live interactive `dstm` boot against the running model.
  All composition is verified; the first real session is phase 2.

## First session checklist (next agent / next human)

1. Start the model: `C:\Code\Ai_Model\start-qwen36-35b-ablit-APEXMiniPlus-262k.bat`
   (listens on 127.0.0.1:8080, no key; first request warms up ~1–2 min).
2. `dstm` from a scratch project dir; confirm: moon theme (gold accent),
   `DST·Moon` wordmark, model line shows `Qwen36-35B-ablit`.
3. Watch the first hello's token cost — the whole point was killing the
   33k hello. If it's high, check for workspace AGENTS.md size and
   `/context_status` (via the agent-tools plugin).
4. Tool calling: give the model a small file task; llama.cpp runs with
   `--jinja` so native tool_calls should work. If args come back
   malformed, note the model's quirk (CometStream tracked these
   per-model in AGENTS.md).
5. Sandbox check: ask the agent to write OUTSIDE the workspace — expect
   `FS_SANDBOX_DENIED`, not a write.

## Gotchas learned on day one

- The fork is a pnpm workspace: NEVER `npm install` it (`workspace:*`
  protocol). Use `npx -y pnpm@11.21.0 install --config.nodeLinker=hoisted`.
- `pnpm -r pack` drops tarballs in the workspace ROOT, not package dirs —
  the installer moves them from `engine/*.tgz`, not `engine/<pkg>/`.
- Three version exemptions are required (installer grants them):
  dsh-code-runtime-worker-thread@rc.6, dsh-agent-presets@rc.6,
  dsh-experimental-tool-agent-team@0.2.1-rc.2-moon.1 — all on dsh
  0.2.1-rc.2, all mirroring Comet's proven profile.
- `patch: entry "tool-ralph" not found` at boot is upstream noise (Comet
  shows it too) — ignore.
- Comet's profile `~/.dsh/profiles/dsh-tui/cordis.patch.yml` holds live
  credentials. Never copy from it; Moon's profile is hand-written.
- Thai rendering (2026-10-31): TRIED AND REVERTED. A merged font family
  ("Cascadia Prompt" = WT-bundled Cascadia Mono 2407 + Prompt, built with
  fontTools pyftmerge, per-user installed) put real Prompt Thai in the
  terminal BUT the English went visibly wrong — Prompt's proportional
  kerning/GPOS leaks into the terminal cell grid (irregular letter gaps),
  and the user chose stock over it. Final state: settings.json has NO font
  override (WT default Cascadia Mono, bundled 2407 cut; backup at
  `settings.json.bak-2026-10-31`). The plain Prompt family remains
  installed per-user (harmless; GUI apps can use it). If Thai-in-terminal
  is ever revisited, the merge must ALSO strip/keep-out Prompt's Latin
  GPOS kerning — and WT has no configurable fallback list (face is a
  string; arrays are rejected by the schema).

/**
 * DST Moon: live progress for tool calls whose JSON arguments are still
 * streaming (`assistant.delta` kind `tool-args`).
 *
 * A local model can spend many minutes emitting one `write` call; the
 * transcript used to stay silent until `tool.call` (the call only starts
 * once its arguments are complete). These checks pin the Moon-only fix:
 *
 *  1. the first delta opens one provisional tool card carrying the decoded
 *     target path and a `Creating file…` counter line;
 *  2. the decoded body tail publishes at most once a second and grows with
 *     the stream (JSON escapes — `\"`, `\n`, `\uXXXX` — resolve, including
 *     an escape split across two deltas);
 *  3. the real `tool.call` adopts the SAME row (no duplicate card, no double
 *     active-tool count) and retires the generation preview, so execution
 *     time starts at the call;
 *  4. `tool.result` settles it like any other card;
 *  5. abandoned attempts, turn ends, question-presented calls and replays
 *     never leave a phantom card behind;
 *  6. the counter line is localized and a non-file tool says
 *     `Generating arguments…` instead of claiming a file is being created.
 *
 * Run: node --import tsx/esm scripts/verify-tool-stream-card.ts
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'

const [
  { PassThrough, Writable },
  React,
  { Terminal: XTerm },
  { render },
  { AssistantToolUseMessage },
  { settle, viewportLines },
  { createChannelProjection },
  { createInitialChannelView },
] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/messages/AssistantToolUseMessage.js'),
  import('./lib/term-test.mjs'),
  import('../src/channel/projection.js'),
  import('../src/dsh-adapter/channel/state.js'),
])
type AgentEvent = import('../src/agent/events.js').AgentEvent
type ChatRow = import('../src/adapter/ports/channel-view.js').ChatRow

let failures = 0
let passed = 0
const check = (name: string, ok: boolean, extra = ''): void => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra !== '' && !ok ? `  (${extra})` : ''}`)
  if (ok) passed += 1
  else failures += 1
}
const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function projector() {
  const view = createInitialChannelView(
    { model: 'm', provider: 'p', cwd: '/fixture' },
    { agentId: 'a', sessionId: 's', mode: { id: 'normal', name: 'Normal' } as never, cwdDescription: '/fixture' },
  )
  const state = { ...view, emit: () => undefined } as Parameters<typeof createChannelProjection>[0]
  const projection = createChannelProjection(state, {
    rowIds: { value: 0 },
    resetContextWarning: () => undefined,
    checkContextWarning: () => undefined,
    notify: () => () => undefined,
    jobs: { onOutputSeen: () => undefined, onStarted: () => undefined },
    inputConvergence: { cancelInFlight: false },
    selectionAttached: () => undefined,
  })
  return {
    state,
    apply: (events: AgentEvent[], replay = false) => projection.apply(events, { replay }),
    rowsOf: (callId: string): ChatRow[] => state.rows.filter(row => row.tool?.callId === callId),
  }
}

let clock = 1
const attempt = (attemptId = 'a1', turn = 1, step = 1): AgentEvent => ({ type: 'assistant.attempt.start', attemptId, turn, step, time: clock++ })
const argsDelta = (callId: string, partialJson: string, name?: string): AgentEvent => ({
  type: 'assistant.delta',
  attemptId: 'a1',
  index: 0,
  time: clock++,
  delta: { kind: 'tool-args', callId, partialJson, ...(name === undefined ? {} : { name }) },
})
const toolCall = (callId: string, name: string, argsJson: string): AgentEvent => ({
  type: 'tool.call',
  seq: clock++,
  turn: 1,
  step: 1,
  callId,
  name,
  argsJson,
  presentation: { card: 'diff', title: `Write /fixture/big.py`, diffs: [{ path: '/fixture/big.py', oldText: null, newText: 'line 1\nline 2\n' }] },
  time: clock++,
})
const toolResult = (callId: string): AgentEvent => ({
  type: 'tool.result',
  seq: clock++,
  turn: 1,
  step: 1,
  callId,
  isError: false,
  time: clock++,
  content: [{ type: 'text', text: 'Created file' }],
  text: 'Created file',
})
const turnEnd = (): AgentEvent => ({ type: 'turn.end', turn: 1, reason: { kind: 'completed' }, time: clock++ })

// ── 1. first delta opens the card ───────────────────────────────────────
{
  const { state, apply, rowsOf } = projector()
  apply([attempt()])
  apply([argsDelta('w1', '{"file_path":"/fixture/big.py","content":"line 1\\nline 2\\n', 'write')])
  const rows = rowsOf('w1')
  const card = rows[0]
  check('1 the first tool-args delta opens exactly one tool card', rows.length === 1 && card.kind === 'tool')
  check('1 the card is running and already counted', card.tool?.status === 'running' && state.activeToolCount === 1, `count=${state.activeToolCount}`)
  check('1 the decoded FILE PATH titles the card', (card.tool?.callView as { title?: string } | undefined)?.title === 'Write /fixture/big.py', JSON.stringify(card.tool?.callView))
  check('1 the progress line says the file is being created', card.tool?.streamProgress?.includes('Creating file') === true, card.tool?.streamProgress)
  check('1 the line counter reads the decoded body (2 lines)', card.tool?.streamProgress?.includes('2 lines') === true, card.tool?.streamProgress)
  check('1 the body tail carries the decoded content', card.tool?.liveOutput === 'line 1\nline 2\n', JSON.stringify(card.tool?.liveOutput))
  check('1 no raw JSON leaks into the card header', card.tool?.argsText === '')

  // ── 2. throttle + growth ──────────────────────────────────────────────
  const firstLine = card.tool?.streamProgress
  apply([argsDelta('w1', 'line 3\\nline 4\\n')])
  const beforeTick = card.tool?.streamProgress
  check('2 a delta inside the 1 s window does not repaint', beforeTick === firstLine)
  await wait(1100)
  apply([argsDelta('w1', 'line 5\\n')])
  check('2 the next window repaints the counters', (card.tool?.streamProgress ?? '').includes('5 lines') === true, card.tool?.streamProgress)
  check('2 the decoded tail grows with the stream', card.tool?.liveOutput?.includes('line 5') === true, JSON.stringify(card.tool?.liveOutput))

  // ── 3. the real call adopts the same row ─────────────────────────────
  const rowId = card.id
  const rowsBefore = state.rows.length
  apply([toolCall('w1', 'write', '{"file_path":"/fixture/big.py","content":"line 1\\nline 2\\nline 3\\nline 4\\nline 5\\n"}')])
  const adopted = rowsOf('w1')
  check('3 adoption keeps ONE card with the SAME row id', adopted.length === 1 && adopted[0]!.id === rowId && state.rows.length === rowsBefore, `${adopted.length} cards / ${state.rows.length} rows`)
  check('3 adoption installs the real arguments and presentation', (adopted[0]!.tool?.callView as { card?: string } | undefined)?.card === 'diff' && adopted[0]!.tool?.argsFull?.includes('line 5') === true)
  check('3 the generation preview is retired', adopted[0]!.tool?.streamProgress === undefined && adopted[0]!.tool?.liveOutput === undefined)
  check('3 the active-tool count was not doubled', state.activeToolCount === 1, `count=${state.activeToolCount}`)

  // ── 4. result settles like any card ──────────────────────────────────
  apply([toolResult('w1')])
  check('4 the result settles the adopted card', adopted[0]!.tool?.status === 'ok' && adopted[0]!.tool?.durationMs !== undefined && state.activeToolCount === 0)
  check('4 the settled card keeps the real result', adopted[0]!.tool?.resultText === 'Created file')
}

// ── 5. cleanup paths ────────────────────────────────────────────────────
{
  const { state, apply, rowsOf } = projector()
  apply([attempt(), argsDelta('w2', '{"file_path":"/fixture/a.py","content":"x', 'write')])
  check('5 a provisional card exists before the abandonment', rowsOf('w2').length === 1 && state.activeToolCount === 1)
  apply([attempt('a2')])
  check('5 a superseded attempt takes its provisional card with it', rowsOf('w2').length === 0 && state.activeToolCount === 0)
}
{
  const { state, apply, rowsOf } = projector()
  apply([attempt(), argsDelta('w3', '{"file_path":"/fixture/b.py","content":"x', 'write')])
  apply([turnEnd()])
  check('5 turn end drops a call that never executed', rowsOf('w3').length === 0 && state.activeToolCount === 0)
}
{
  const { state, apply, rowsOf } = projector()
  apply([attempt(), argsDelta('q1', '{"question":"long body', 'ask_user_question')])
  apply([{ ...toolCall('q1', 'ask_user_question', '{"question":"q"}'), presentation: { card: 'question' } } as AgentEvent])
  check('5 a question-presented call leaves no phantom card', rowsOf('q1').length === 0 && state.activeToolCount === 0)
}
{
  const { state, apply, rowsOf } = projector()
  apply([attempt(), argsDelta('w4', '{"file_path":"/fixture/c.py","content":"x', 'write')], true)
  check('5 replay never opens provisional cards', rowsOf('w4').length === 0 && state.activeToolCount === 0)
}

// ── 6. escapes, parallel calls, non-file tools ─────────────────────────
{
  const { state, apply, rowsOf } = projector()
  apply([attempt()])
  // A quote escape closes a string early inside the content value.
  apply([argsDelta('e1', '{"file_path":"/fixture/e.txt","content":"a\\"', 'write')])
  await wait(1100)
  apply([argsDelta('e1', 'b\\nc\\u0041')])
  const card = rowsOf('e1')[0]!
  check('6 escaped quotes and newlines decode in the tail', card.tool?.liveOutput?.includes('a"b\ncA') === true, JSON.stringify(card.tool?.liveOutput))
}
{
  const { state, apply, rowsOf } = projector()
  apply([attempt()])
  apply([argsDelta('p1', '{"file_path":"/fixture/p1.py","content":"a', 'write'), argsDelta('p2', '{"command":"npm test', 'bash')])
  check('6 parallel streaming calls get one card each', rowsOf('p1').length === 1 && rowsOf('p2').length === 1 && state.activeToolCount === 2)
  const bash = rowsOf('p2')[0]!
  check('6 a non-file tool says arguments, not "creating file"', bash.tool?.streamProgress?.includes('Generating arguments') === true, bash.tool?.streamProgress)
}

// ── 7. the card on screen ───────────────────────────────────────────────
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode() { return this }
  ref() { return this }
  unref() { return this }
}
{
  const cols = 80
  const rows = 20
  const term = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
  class FakeStdout extends Writable {
    columns = cols
    rows = rows
    isTTY = true
    _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { term.write(String(chunk), cb) }
  }
  const tool = {
    callId: 'r1',
    name: 'write',
    argsText: '',
    status: 'running' as const,
    callView: { card: 'generic' as const, title: 'Write /fixture/big.py' },
    startedAt: Date.now(),
    streamProgress: 'Creating file… 2.1k chars · 48 lines · 12s',
    liveOutput: 'def main():\n    print("hello")\n',
  }
  const app = await render(
    React.createElement(AssistantToolUseMessage, { tool: tool as never, marginTopOnTurn: false, verbose: false }),
    { stdout: new FakeStdout() as never, stdin: new FakeStdin() as never, stderr: new FakeStdout() as never, exitOnCtrlC: false, patchConsole: false },
  )
  const text = (): string => viewportLines(term, rows).join('\n')
  await settle(() => text().includes('print("hello")'))
  check('7 the header shows the target path', text().includes('Write /fixture/big.py'), text())
  check('7 the progress line replaces the plain running clock', text().includes('Creating file… 2.1k chars · 48 lines · 12s') && !text().includes('Running…'), text())
  check('7 the live body tail is on screen', text().includes('def main():') && text().includes('print("hello")'), text())
  await app.unmount()
}

// ── 8. the real DSH frame translator ───────────────────────────────────
{
  const { createChannelProjection: createDshProjection } = await import('../src/dsh-adapter/channel/projection.js')
  const view = createInitialChannelView(
    { model: 'm', provider: 'p', cwd: '/fixture' },
    { agentId: 'a', sessionId: 's', mode: { id: 'normal', name: 'Normal' } as never, cwdDescription: '/fixture' },
  )
  const state = { ...view, emit: () => undefined } as Parameters<typeof createDshProjection>[0]
  const dsh = createDshProjection(state, {
    agent: () => ({}) as never,
    rowIds: { value: 0 },
    resetContextWarning: () => undefined,
    checkContextWarning: () => undefined,
    notify: () => undefined,
    jobs: { onOutputSeen: () => undefined, onStarted: () => undefined },
    inputConvergence: { cancelInFlight: false },
    attachments: () => undefined,
    selectionAttached: () => undefined,
  })
  dsh.renderStreamFrame({ type: 'start', attemptId: 'att', revision: 1, turn: 1, step: 1 } as never)
  dsh.renderStreamFrame({
    type: 'chunk',
    attemptId: 'att',
    revision: 2,
    index: 1,
    time: Date.now(),
    chunk: { type: 'tool-call-delta', index: 0, id: 'frame-call', name: 'write', argumentsDelta: '{"file_path":"/fixture/from-frame.py","content":"a\\nb\\n' },
  } as never)
  const row = state.rows.find(candidate => candidate.tool?.callId === 'frame-call')
  check(
    '8 a live DSH AssistantStreamFrame reaches the provisional card',
    row !== undefined &&
      (row.tool?.callView as { title?: string } | undefined)?.title === 'Write /fixture/from-frame.py' &&
      row.tool?.streamProgress?.includes('2 lines') === true,
    JSON.stringify(row?.tool),
  )
}

console.log(`\n${failures === 0 ? 'ALL PASS' : 'FAILURES'}: ${passed} passed, ${failures} failed`)
process.exit(failures === 0 ? 0 : 1)

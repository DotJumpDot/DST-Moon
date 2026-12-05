/**
 * DST Comet agent tools.
 *
 * Three model-facing tools the stock harness does not ship:
 *
 *  - `context_status`: the calling agent reads its own context pressure —
 *    used tokens, window, percent, and when auto-compaction triggers.
 *    Stock DSH feeds the token meter to the UI only; the model itself is
 *    blind. Sources: `tokenMeter.measure()` (current surface estimate)
 *    and the meter's registered 'contextPressure' session projection
 *    (last request's real prompt size + route capacity). Newer hosts
 *    expose that read as `tokenMeter.contextPressure()`; hosts through
 *    0.2.1-rc.2 (run-9 §1) have no such method, so the same state is
 *    read via `sessionProjections.stateOf(session, 'contextPressure')`.
 *
 *  - `session_compact`: the agent asks for compaction at a checkpoint IT
 *    chooses (the human `/compact` path is `compaction.compactNow()`,
 *    which requires an idle agent — `runMaintenance` throws mid-turn).
 *    A mid-turn tool call therefore schedules the compaction for the
 *    turn's end (`agent.whenIdle()`), with one retry on a racing wake via
 *    the `agent/status` event. The next turn starts from the compacted
 *    history.
 *
 *  - `html_preview`: renders a local HTML file in a real headless browser
 *    (the system Chrome/Edge via `playwright-core`; NO Playwright browser
 *    download and NO MCP server) and reports what a user would see:
 *    uncaught page errors, console errors, failed resource loads, broken
 *    images, horizontal overflow, the title and a visible-text sample.
 *    Saves a screenshot PNG for the human and returns its path. One small
 *    schema — deliberately not Playwright MCP, whose dozens of tools and
 *    large schemas would wreck a local model's first-hello budget.
 *
 * Run-5 advice §7 — two activation bugs, both fixed:
 *
 * 1. The plugin injected the LAZILY-mounted `compaction` service, so it
 *    sat "pending (waiting for service: compaction)" and `apply()` never
 *    ran — no agent ever saw the tools. `inject` now names only eager
 *    services.
 * 2. Host-realm service access: `compaction`/`tokenMeter` mount in each
 *    session's preset isolate realm, not the host realm a profile bundle
 *    lives in — a host-side `ctx.compaction` can stay undefined forever
 *    even though every session has the service. Tools are therefore
 *    registered PER AGENT on `agent.ctx` (the same scaffold the live-proven
 *    tool-agent-team uses), so every service lookup happens in the agent's
 *    own realm. Scoped registrations shadow globals, so this is safe even
 *    where a host lookup would have worked.
 *
 * Run-7 advice P0-4 — a third correction, and the definitive one: cordis
 * property access on a context is guarded (`cannot get property "tokenMeter"
 * without inject`) unless the name is in THAT context's inject list, and the
 * agent context does not inject compaction/tokenMeter. The sanctioned
 * inject-free lookup is `ctx.get(name)` ("read a service from the store
 * without the inject requirement", returning undefined while the providing
 * fiber is not active) — the same pattern upstream's translator uses for
 * optional service access. Every service read below goes through
 * `serviceCtx.get(...)`; the property syntax never appears again.
 *
 * @module @dst-moon/agent-tools
 */

import { createServer } from 'node:http'
import { existsSync, mkdirSync, readFile } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dst-moon-agent-tools'
export const inject = ['tools', 'agents']

/** Compact, retrying once if a racing wake beat the idle transition. */
function scheduleCompact(serviceCtx, agent) {
  const controller = new AbortController()
  const offDispose = serviceCtx.on('dispose', () => controller.abort())
  let retried = false
  const run = async () => {
    try {
      // Resolve the lazy service here: by turn end the runtime is mounted.
      const compaction = serviceCtx.get('compaction')
      if (compaction === undefined) throw Object.assign(new Error('no compaction service'), { code: 'no-service' })
      // null = nothing useful to compact; outcomes (including failures)
      // surface through the session log's compaction events either way.
      await compaction.compactNow(agent, controller.signal)
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined
      if ((code === 'busy' || code === 'no-service') && !retried) {
        retried = true
        const off = serviceCtx.on('agent/status', payload => {
          if (payload.agent !== agent || payload.status !== 'idle') return
          off()
          void run()
        })
        return
      }
      // cancelled / changed / summary / commit / persistence: recorded in
      // the session log; nothing further for the tool to do post-turn.
    } finally {
      if (!retried) offDispose()
    }
  }
  void Promise.resolve(agent.whenIdle()).then(run, () => offDispose())
}

function formatTokens(tokens) {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens)
}

/* ── html_preview: local HTML rendered by the system browser ─────────────
 * Deliberately a single small tool, not Playwright MCP: the MCP surface is
 * dozens of tools with large schemas, which for a local model costs more
 * first-hello tokens than the whole rest of this toolset and hurts tool
 * selection. `playwright-core` drives the ALREADY-INSTALLED Chrome/Edge
 * (no browser download); a tiny static server gives the page a normal
 * http:// origin so relative assets, ES modules and fetch work exactly as
 * they would when the user opens the file. The model gets text it can act
 * on (errors, 404s, overflow, visible text); the human gets a PNG path.
 */

const PREVIEW_TIMEOUT_MS = 25_000
const PREVIEW_ENTRIES_PER_LIST = 6
const PREVIEW_LINE_MAX = 240

const PREVIEW_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
}

/** Screenshot dir: the Moon data dir, never the repo. */
function previewDir() {
  return process.env.DSH_HTML_PREVIEW_DIR
    ?? join(process.env.DSH_TUI_STATE_DIR ?? join(homedir(), '.dst-moon'), 'previews')
}

/** The already-installed browser to drive, most preferred first. */
function browserCandidates() {
  const candidates = []
  if (typeof process.env.DSH_HTML_PREVIEW_BROWSER === 'string' && process.env.DSH_HTML_PREVIEW_BROWSER !== '') {
    candidates.push(process.env.DSH_HTML_PREVIEW_BROWSER)
  }
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = process.env.LOCALAPPDATA
    candidates.push(
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
    if (localAppData !== undefined) candidates.push(join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser')
  }
  return candidates
}

function findBrowser() {
  for (const candidate of browserCandidates()) {
    if (candidate !== '' && existsSync(candidate)) return candidate
  }
  return undefined
}

function clampInteger(value, fallback, min, max) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback
}

/** One report line: whitespace folded, capped at a readable length. */
function oneLine(value, cap = PREVIEW_LINE_MAX) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length <= cap ? text : `${text.slice(0, cap)}…`
}

function timestamp(date = new Date()) {
  const pad = value => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** Serve the HTML file's directory over loopback (module scripts, fetch, CORS). */
function serveDirectory(root, entry) {
  const server = createServer((request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname)
      // Browsers always ask for /favicon.ico; a page without one is not broken.
      if (pathname === '/favicon.ico') {
        response.writeHead(204).end()
        return
      }
      const relative = pathname === '/' ? entry : pathname.replace(/^\/+/u, '')
      const target = resolve(root, relative)
      if (target !== root && !target.startsWith(root + sep)) {
        response.writeHead(403).end('forbidden')
        return
      }
      readFile(target, (error, data) => {
        if (error) {
          response.writeHead(404).end('not found')
          return
        }
        response.writeHead(200, {
          'content-type': PREVIEW_MIME[extname(target).toLowerCase()] ?? 'application/octet-stream',
          'cache-control': 'no-store',
        }).end(data)
      })
    } catch {
      response.writeHead(400).end('bad request')
    }
  })
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen(server))
  })
}

/** The in-page layout audit (runs inside the browser). */
function auditPage() {
  const doc = document.documentElement
  const body = document.body
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  const overflowing = []
  for (const element of document.querySelectorAll('body *')) {
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    if (rect.right > viewportWidth + 1 || rect.left < -1) {
      const id = element.id === '' ? '' : `#${element.id}`
      const classes = typeof element.className === 'string' && element.className.trim() !== ''
        ? `.${element.className.trim().split(/\s+/u).slice(0, 2).join('.')}`
        : ''
      overflowing.push(`${element.tagName.toLowerCase()}${id}${classes} (left ${Math.round(rect.left)}, right ${Math.round(rect.right)})`)
      if (overflowing.length >= 6) break
    }
  }
  const brokenImages = []
  for (const image of document.images) {
    if (image.complete && image.naturalWidth === 0) {
      const source = String(image.getAttribute('src') ?? image.currentSrc ?? '').replace(/\s+/gu, ' ').trim()
      brokenImages.push(source.slice(0, 120))
    }
    if (brokenImages.length >= 6) break
  }
  const visibleText = (body?.innerText ?? '').replace(/\s+/gu, ' ').trim()
  return {
    title: document.title,
    viewport: `${viewportWidth}x${viewportHeight}`,
    documentWidth: doc.scrollWidth,
    documentHeight: doc.scrollHeight,
    elementCount: document.querySelectorAll('*').length,
    overflowing,
    brokenImages,
    text: visibleText.slice(0, 500),
  }
}

function pushCapped(list, value) {
  if (list.length < PREVIEW_ENTRIES_PER_LIST) list.push(value)
}

/** JSON of an evaluate() result, capped for the report. */
function safeJson(value, cap = 500) {
  if (value === undefined) return '(undefined)'
  try {
    const json = typeof value === 'string' ? value : JSON.stringify(value)
    return json === undefined ? String(value) : oneLine(json, cap)
  } catch {
    return oneLine(String(value), cap)
  }
}

/** The selector an action needs, with a precise error when it is missing. */
function requiredSelector(action, label) {
  const selector = typeof action.selector === 'string' ? action.selector.trim() : ''
  if (selector === '') throw new Error(`${label} needs a selector`)
  return selector
}

/** Short label for the report's Actions section. */
function describeAction(action) {
  const selector = typeof action.selector === 'string' ? action.selector : ''
  switch (action.type) {
    case 'click': return `click ${selector}`
    case 'fill': return `fill ${selector} = "${oneLine(action.value ?? '', 60)}"`
    case 'type': return `type ${selector} = "${oneLine(action.value ?? '', 60)}"`
    case 'hover': return `hover ${selector}`
    case 'check': return `check ${selector}`
    case 'uncheck': return `uncheck ${selector}`
    case 'select': return `select ${selector} = "${oneLine(action.value ?? '', 60)}"`
    case 'press': return selector === '' ? `press ${action.key ?? 'Enter'}` : `press ${action.key ?? 'Enter'} on ${selector}`
    case 'drag': return `drag ${selector} → ${action.to ?? '?'}`
    case 'scroll': {
      const dx = Number(action.dx ?? 0)
      const dy = Number(action.dy ?? 0)
      if (dx === 0 && dy === 0) return `scroll ${selector || '(page)'} into view`
      return `scroll ${selector || 'page'} by ${dx},${dy}`
    }
    case 'wait': return `wait ${action.ms ?? 500}ms`
    case 'wait_for': return `wait for ${selector}`
    case 'wait_idle': return 'wait for network idle'
    case 'screenshot': return `screenshot${typeof action.value === 'string' && action.value !== '' ? ` "${oneLine(action.value, 40)}"` : ''}`
    case 'evaluate': return `evaluate ${oneLine(action.script ?? '', 80)}`
    case 'assert': {
      const criteria = [
        typeof action.visible === 'boolean' ? (action.visible ? 'visible' : 'hidden') : undefined,
        typeof action.checked === 'boolean' ? (action.checked ? 'checked' : 'unchecked') : undefined,
        typeof action.text === 'string' ? `text~"${oneLine(action.text, 40)}"` : undefined,
        typeof action.value === 'string' ? `value~"${oneLine(action.value, 40)}"` : undefined,
        typeof action.count === 'number' ? `count=${action.count}` : undefined,
        typeof action.url === 'string' ? `url~"${oneLine(action.url, 40)}"` : undefined,
      ].filter(Boolean)
      return `assert ${selector === '' ? '' : `${selector} `}${criteria.join(', ')}`
    }
    default: return String(action.type)
  }
}

/**
 * Run one page action. Playwright's locators auto-wait; a missing element,
 * timeout or failed assertion rejects and stops the run. The returned string
 * is the action's detail (the evaluate result, a step screenshot path, …).
 * `stepScreenshot` names the PNG a `screenshot` action writes.
 */
async function runAction(page, action, stepScreenshot) {
  const timeout = clampInteger(action.timeout_ms, 5000, 500, 30_000)
  switch (action.type) {
    case 'click':
      await page.locator(requiredSelector(action, 'click')).first().click({ timeout })
      return undefined
    case 'fill':
      await page.locator(requiredSelector(action, 'fill')).first().fill(String(action.value ?? ''), { timeout })
      return undefined
    case 'type':
      // Real keystrokes (keydown/input/keyup per character), unlike fill().
      await page.locator(requiredSelector(action, 'type')).first().pressSequentially(String(action.value ?? ''), { delay: 10, timeout })
      return undefined
    case 'hover':
      await page.locator(requiredSelector(action, 'hover')).first().hover({ timeout })
      return undefined
    case 'check':
      await page.locator(requiredSelector(action, 'check')).first().check({ timeout })
      return undefined
    case 'uncheck':
      await page.locator(requiredSelector(action, 'uncheck')).first().uncheck({ timeout })
      return undefined
    case 'select': {
      const selector = requiredSelector(action, 'select')
      await page.locator(selector).first().selectOption(String(action.value ?? ''), { timeout })
      return undefined
    }
    case 'press': {
      const key = String(action.key ?? 'Enter')
      const selector = typeof action.selector === 'string' ? action.selector.trim() : ''
      // No selector = document-level key (Escape to close a modal, shortcuts).
      if (selector === '') await page.keyboard.press(key)
      else await page.locator(selector).first().press(key, { timeout })
      return undefined
    }
    case 'drag': {
      const from = requiredSelector(action, 'drag')
      const to = typeof action.to === 'string' ? action.to.trim() : ''
      if (to === '') throw new Error('drag needs to (the target selector)')
      await page.locator(from).first().dragTo(page.locator(to).first(), { timeout })
      return undefined
    }
    case 'scroll': {
      const dx = clampInteger(action.dx, 0, -20_000, 20_000)
      const dy = clampInteger(action.dy, 0, -20_000, 20_000)
      const selector = typeof action.selector === 'string' ? action.selector.trim() : ''
      if (dx === 0 && dy === 0) {
        if (selector === '') throw new Error('scroll needs a selector (scroll into view) or dx/dy')
        await page.locator(selector).first().scrollIntoViewIfNeeded({ timeout })
        return 'scrolled into view'
      }
      if (selector === '') {
        await page.evaluate(delta => window.scrollBy(delta.dx, delta.dy), { dx, dy })
        return `scrolled ${dx},${dy}`
      }
      await page.locator(selector).first().evaluate((element, delta) => element.scrollBy(delta.dx, delta.dy), { dx, dy })
      return `scrolled ${selector} by ${dx},${dy}`
    }
    case 'wait': {
      const ms = clampInteger(action.ms, 500, 0, 10_000)
      await page.waitForTimeout(ms)
      return `waited ${ms}ms`
    }
    case 'wait_for':
      await page.locator(requiredSelector(action, 'wait_for')).first().waitFor({ state: 'visible', timeout })
      return undefined
    case 'wait_idle':
      await page.waitForLoadState('networkidle', { timeout })
      return 'network idle'
    case 'screenshot': {
      if (stepScreenshot === undefined) throw new Error('screenshot is not available in this run')
      const path = stepScreenshot()
      await page.screenshot({ path, fullPage: action.full_page === true })
      return path
    }
    case 'evaluate': {
      const script = (typeof action.script === 'string' ? action.script.trim() : '').replace(/;+\s*$/u, '')
      if (script === '') throw new Error('evaluate needs script')
      // One wrapper serves both shapes: a bare expression is returned as the
      // value; an arrow/function expression is called (an async result is
      // awaited by page.evaluate). No regex guessing about "(" prefixes.
      const expression = `(() => { const value = (${script}); return typeof value === 'function' ? value() : value })()`
      return safeJson(await page.evaluate(expression))
    }
    case 'assert': {
      const selector = typeof action.selector === 'string' ? action.selector.trim() : ''
      const hasVisible = typeof action.visible === 'boolean'
      const hasChecked = typeof action.checked === 'boolean'
      const hasText = typeof action.text === 'string'
      const hasValue = typeof action.value === 'string'
      const hasCount = typeof action.count === 'number'
      const hasUrl = typeof action.url === 'string'
      if (!hasVisible && !hasChecked && !hasText && !hasValue && !hasCount && !hasUrl) {
        throw new Error('assert needs at least one of visible, checked, text, value, count, url')
      }
      if (hasUrl) {
        const actual = page.url()
        if (!actual.includes(action.url)) throw new Error(`expected the page URL to contain ${JSON.stringify(action.url)}, got ${JSON.stringify(actual)}`)
      }
      if (hasVisible || hasChecked || hasText || hasValue || hasCount) {
        if (selector === '') throw new Error('assert needs a selector for visible/checked/text/value/count')
        if (hasCount) {
          const actual = await page.locator(selector).count()
          if (actual !== action.count) throw new Error(`expected ${action.count} element(s) for "${selector}", found ${actual}`)
        }
        if (hasVisible) {
          await page.locator(selector).first().waitFor({ state: action.visible ? 'visible' : 'hidden', timeout })
        }
        if (hasChecked) {
          const actual = await page.locator(selector).first().isChecked({ timeout })
          if (actual !== action.checked) throw new Error(`expected "${selector}" to be ${action.checked ? 'checked' : 'unchecked'}`)
        }
        if (hasText) {
          const actual = (await page.locator(selector).first().textContent({ timeout })) ?? ''
          if (!actual.includes(action.text)) throw new Error(`expected text of "${selector}" to contain ${JSON.stringify(action.text)}, got ${JSON.stringify(oneLine(actual, 160))}`)
        }
        if (hasValue) {
          const actual = await page.locator(selector).first().inputValue({ timeout })
          if (!actual.includes(action.value)) throw new Error(`expected value of "${selector}" to contain ${JSON.stringify(action.value)}, got ${JSON.stringify(oneLine(actual, 160))}`)
        }
      }
      return undefined
    }
    default:
      throw new Error(`unknown action type "${String(action.type)}"`)
  }
}

/**
 * Render one local HTML file, optionally drive it, and collect the report +
 * screenshot. Exported for probe-html-preview.mjs.
 * @param {{ filePath: string, width?: number, height?: number, fullPage?: boolean, waitMs?: number, actions?: readonly object[], acceptDialogs?: boolean }} options
 * @returns {Promise<{ ok: boolean, screenshot: string, report: string }>}
 */
export async function renderHtmlPreview({ filePath, width = 1280, height = 800, fullPage = false, waitMs = 800, actions = [], acceptDialogs = false }) {
  const absolute = resolve(filePath)
  if (!existsSync(absolute)) throw new Error(`html_preview: file not found: ${absolute}`)
  const browserPath = findBrowser()
  if (browserPath === undefined) {
    throw new Error('html_preview: no Chrome/Edge executable found; set DSH_HTML_PREVIEW_BROWSER to one')
  }
  let chromium
  try {
    ({ chromium } = await import('playwright-core'))
  } catch {
    throw new Error('html_preview: playwright-core is not installed in the plugin (run pnpm install in plugins/dst-moon-agent-tools)')
  }
  const entry = basename(absolute)
  const root = dirname(absolute)
  const consoleErrors = []
  const warnings = []
  const consoleLogs = []
  const pageErrors = []
  const failedRequests = []
  const dialogs = []
  const actionResults = []
  let actionFailure
  let browser
  let server
  try {
    server = await serveDirectory(root, entry)
    const port = server.address().port
    const shotDir = previewDir()
    mkdirSync(shotDir, { recursive: true })
    const screenshot = join(shotDir, `${entry.replace(/[^A-Za-z0-9._-]+/gu, '-')}-${timestamp()}.png`)

    browser = await chromium.launch({
      executablePath: browserPath,
      headless: true,
      args: ['--disable-gpu', '--no-first-run', '--disable-extensions', '--hide-scrollbars'],
    })
    const page = await browser.newPage({ viewport: { width, height } })
    page.on('console', message => {
      const text = oneLine(message.text())
      if (message.type() === 'error') pushCapped(consoleErrors, text)
      else if (message.type() === 'warning') pushCapped(warnings, text)
      else pushCapped(consoleLogs, `[${message.type()}] ${text}`)
    })
    page.on('pageerror', error => pushCapped(pageErrors, oneLine(error?.message ?? error)))
    page.on('requestfailed', request => pushCapped(failedRequests, `network ${request.failure()?.errorText ?? 'failed'}: ${oneLine(request.url(), 160)}`))
    page.on('response', response => {
      if (response.status() >= 400) pushCapped(failedRequests, `HTTP ${response.status()}: ${oneLine(response.url(), 160)}`)
    })
    // alert/confirm/prompt block the page until handled; record every one so
    // the model sees that it fired, then dismiss (or accept with the flag).
    page.on('dialog', dialog => {
      pushCapped(dialogs, `${dialog.type()}: ${oneLine(dialog.message(), 160)} (${acceptDialogs ? 'accepted' : 'dismissed'})`)
      void (acceptDialogs ? dialog.accept() : dialog.dismiss()).catch(() => undefined)
    })

    let navigationError
    try {
      await page.goto(`http://127.0.0.1:${port}/${encodeURIComponent(entry)}`, { waitUntil: 'load', timeout: PREVIEW_TIMEOUT_MS - 5_000 })
      if (waitMs > 0) await page.waitForTimeout(waitMs)
    } catch (error) {
      navigationError = oneLine(error?.message ?? error)
    }
    if (navigationError === undefined && Array.isArray(actions) && actions.length > 0) {
      for (const [index, action] of actions.entries()) {
        const label = describeAction(action ?? {})
        try {
          const stepShot = () => `${screenshot.replace(/\.png$/u, '')}-step${index + 1}.png`
          const detail = await runAction(page, action ?? {}, stepShot)
          actionResults.push(`  ${index + 1}. ${label} — OK${detail === undefined ? '' : ` → ${detail}`}`)
        } catch (error) {
          const message = oneLine(error?.message ?? error)
          actionFailure = `action ${index + 1} (${label}) failed: ${message}`
          actionResults.push(`  ${index + 1}. ${label} — FAILED: ${message}`)
          break
        }
      }
    }
    const audit = navigationError === undefined ? await page.evaluate(auditPage).catch(() => undefined) : undefined
    let shot = ''
    try {
      await page.screenshot({ path: screenshot, fullPage })
      shot = screenshot
    } catch {
      shot = ''
    }
    await browser.close().catch(() => undefined)
    browser = undefined
    await new Promise(resolveClose => server.close(resolveClose))
    server = undefined

    const problems = pageErrors.length + consoleErrors.length + failedRequests.length + (audit?.overflowing.length ?? 0) + (audit?.brokenImages.length ?? 0) + (actionFailure === undefined ? 0 : 1)
    const lines = [
      `HTML preview: ${absolute}`,
      `Screenshot: ${shot === '' ? '(capture failed)' : shot}`,
      `Title: ${audit?.title === undefined || audit.title === '' ? '(none)' : oneLine(audit.title, 120)}`,
    ]
    if (audit !== undefined) {
      lines.push(`Layout: viewport ${audit.viewport}, document ${audit.documentWidth}x${audit.documentHeight}; ${audit.elementCount} elements; ${audit.overflowing.length === 0 ? 'no horizontal overflow' : 'HORIZONTAL OVERFLOW'}; ${audit.brokenImages.length === 0 ? 'all images loaded' : `${audit.brokenImages.length}+ broken image(s)`}.`)
    }
    lines.push(navigationError !== undefined
      ? `Status: navigation FAILED — ${navigationError}`
      : actionFailure !== undefined
        ? `Status: ${actionFailure}`
        : problems === 0
          ? 'Status: OK — no page errors, console errors, failed requests, overflow, broken images or failed actions.'
          : `Status: ${problems} problem(s) — ${pageErrors.length} page error(s), ${consoleErrors.length} console error(s), ${failedRequests.length} failed request(s), ${audit?.overflowing.length ?? 0} overflow element(s), ${audit?.brokenImages.length ?? 0} broken image(s).`)
    if (actionResults.length > 0) lines.push(`Actions (${actions.length} requested):`, ...actionResults)
    if (pageErrors.length > 0) lines.push('Page errors:', ...pageErrors.map(entryLine => `  - ${entryLine}`))
    if (consoleErrors.length > 0) lines.push('Console errors:', ...consoleErrors.map(entryLine => `  - ${entryLine}`))
    if (warnings.length > 0) lines.push('Console warnings:', ...warnings.map(entryLine => `  - ${entryLine}`))
    if (consoleLogs.length > 0) lines.push('Console output:', ...consoleLogs.map(entryLine => `  - ${entryLine}`))
    if (dialogs.length > 0) lines.push('Dialogs:', ...dialogs.map(entryLine => `  - ${entryLine}`))
    if (failedRequests.length > 0) lines.push('Failed requests:', ...failedRequests.map(entryLine => `  - ${entryLine}`))
    if ((audit?.overflowing.length ?? 0) > 0) {
      lines.push(`Horizontal overflow (document ${audit.documentWidth} > viewport ${width}):`, ...audit.overflowing.map(entryLine => `  - ${entryLine}`))
    }
    if ((audit?.brokenImages.length ?? 0) > 0) lines.push('Broken images:', ...audit.brokenImages.map(entryLine => `  - ${entryLine}`))
    if (audit !== undefined && audit.text !== '') lines.push(`Visible text: ${audit.text}`)
    return { ok: navigationError === undefined && problems === 0, screenshot: shot, report: lines.join('\n') }
  } finally {
    if (browser !== undefined) await browser.close().catch(() => undefined)
    if (server !== undefined) await new Promise(resolveClose => server.close(resolveClose))
  }
}

/** Both tool definitions bound to one agent's own service realm. */
function agentTools(serviceCtx, autoCompactRatio) {
  return [
    defineTool({
      name: 'context_status',
      description: "Report this session's current context usage: tokens used, the model's context window, percent used, and the token level where auto-compaction triggers. Call it before long phases, before producing large outputs, or whenever unsure how much context room remains.",
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            usedTokens: { type: 'integer', required: true },
            contextWindow: { type: 'integer', required: true },
            percentUsed: { type: 'number', required: true },
            autoCompactAtTokens: { type: 'integer', required: true },
            baselineKind: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: `Context: ${formatTokens(value.usedTokens)} / ${formatTokens(value.contextWindow)} tokens (${Math.round(value.percentUsed)}%); auto-compact at ${formatTokens(value.autoCompactAtTokens)}.`,
        }],
      },
      execute(_args, exec) {
        const agent = exec.agent
        if (agent === undefined) throw new Error('context_status requires an owning agent session')
        const tokenMeter = serviceCtx.get('tokenMeter')
        if (tokenMeter === undefined) throw new Error('context_status: this runtime has no token meter')
        const measurement = tokenMeter.measure(agent.session)
        // Run-9 §1: hosts through 0.2.1-rc.2 ship no contextPressure()
        // method on the meter — the pressure state lives in the meter's
        // registered 'contextPressure' session projection, which is the
        // exact read the newer method wraps. Prefer the method, fall back
        // to the projection, fail loudly when neither is available.
        let pressure
        if (typeof tokenMeter.contextPressure === 'function') {
          pressure = tokenMeter.contextPressure(agent.session)
        } else {
          const projections = serviceCtx.get('sessionProjections')
          const state = projections?.stateOf(agent.session, 'contextPressure')
          if (state === undefined) {
            throw new Error('context_status: no context pressure read available (token meter present but no contextPressure projection)')
          }
          pressure = state
        }
        // pressureTokens is the last real request's prompt size; the
        // measurement is the live estimate since then. Report the freshest
        // honest number: the live estimate once it exists, else the anchor.
        const used = Math.max(pressure.pressureTokens ?? 0, measurement.totalTokens)
        const window = pressure.contextWindow ?? 0
        const autoCompactAt = window > 0 ? Math.floor(window * autoCompactRatio) : 0
        return Promise.resolve({
          usedTokens: used,
          contextWindow: window,
          percentUsed: window > 0 ? Math.round((used / window) * 1000) / 10 : 0,
          autoCompactAtTokens: autoCompactAt,
          baselineKind: measurement.baseline.kind,
        })
      },
      presentCall: () => ({ card: 'generic', title: 'Check context usage', kind: 'other' }),
    }),
    defineTool({
      name: 'session_compact',
      description: "Compact this session's older history into a summary to free context, at a checkpoint you choose. Compaction runs when the current turn ends and the next turn continues from the compacted history. BEFORE calling: write or update the workspace state file (STATE.md / progress notes) so nothing important lives only in the history being condensed. Pass reason to record why you are compacting (e.g. 'before large crawl phase').",
      parameters: {
        reason: { type: 'string', description: 'One line: why this checkpoint compacts now. Recorded with the schedule.' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            scheduled: { type: 'boolean', required: true },
            detail: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.detail }],
      },
      execute(args, exec) {
        const agent = exec.agent
        if (agent === undefined) throw new Error('session_compact requires an owning agent session')
        const compaction = serviceCtx.get('compaction')
        if (compaction === undefined || typeof agent.whenIdle !== 'function' || typeof agent.runMaintenance !== 'function') {
          throw new Error('session_compact: this runtime does not expose idle compaction')
        }
        scheduleCompact(serviceCtx, agent)
        const reason = typeof args?.reason === 'string' && args.reason.trim() !== '' ? ` Reason: ${args.reason.trim()}` : ''
        return Promise.resolve({
          scheduled: true,
          detail: `Compaction scheduled: it runs when this turn ends. The next turn continues from the compacted history — make sure the state file is current.${reason}`,
        })
      },
      presentCall: () => ({ card: 'generic', title: 'Compact session history', kind: 'other' }),
    }),
    defineTool({
      name: 'html_preview',
      description: 'Render a local HTML file in a real headless browser, optionally drive it (click, fill, type, hover, check, select, press, drag, scroll, wait, evaluate, assert) and report what a user would see: uncaught page errors, console errors and output, failed resource loads (404s), broken images, horizontal overflow, the page title and a sample of the visible text. Saves a screenshot PNG after the actions and returns its path; a screenshot action saves intermediate states too. Use it to verify HTML and to run UI checks instead of assuming the page works.',
      parameters: {
        file_path: { type: 'string', required: true, description: 'Local HTML file to render (absolute, or relative to the workspace).' },
        width: { type: 'integer', description: 'Viewport width in CSS pixels (default 1280).' },
        height: { type: 'integer', description: 'Viewport height in CSS pixels (default 800).' },
        full_page: { type: 'boolean', description: 'Capture and judge the whole page instead of just the viewport (default false).' },
        wait_ms: { type: 'integer', description: 'Extra milliseconds to wait after load for JS/animations (default 800, max 10000).' },
        accept_dialogs: { type: 'boolean', description: 'Accept alert/confirm/prompt dialogs instead of dismissing them (default false). Every dialog is reported either way.' },
        actions: {
          type: 'array',
          description: 'Optional steps run in order before the report and screenshot; the first failure stops the run. Each step needs type plus the fields it uses.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              type: {
                type: 'string',
                required: true,
                enum: ['click', 'fill', 'type', 'hover', 'check', 'uncheck', 'select', 'press', 'drag', 'scroll', 'wait', 'wait_for', 'wait_idle', 'screenshot', 'evaluate', 'assert'],
                description: 'click/fill/type/hover/check/uncheck/select/press/drag target selectors; scroll scrolls (selector into view, or by dx/dy); wait pauses ms; wait_for waits until a selector is visible; wait_idle waits for the network to settle; screenshot saves a step PNG; evaluate runs script in the page; assert checks visible/checked/text/value/count/url.',
              },
              selector: { type: 'string', description: 'Playwright selector: CSS (#id, .class, input[name=x]), text=Label, role=button[name="Save"], or a combination. Omit for a document-level press.' },
              to: { type: 'string', description: 'drag: the target selector to drop onto.' },
              value: { type: 'string', description: 'fill/type: text to enter; select: option value; assert: expected value substring; screenshot: optional label shown in the report.' },
              key: { type: 'string', description: 'press: key name (default Enter); no selector = document-level key (e.g. Escape).' },
              script: { type: 'string', description: 'evaluate: JavaScript expression or arrow function run in the page; its JSON-serializable return value is reported.' },
              ms: { type: 'integer', description: 'wait: milliseconds to pause (default 500, max 10000).' },
              dx: { type: 'integer', description: 'scroll: horizontal pixels, negative = left (default 0).' },
              dy: { type: 'integer', description: 'scroll: vertical pixels, negative = up (default 0).' },
              visible: { type: 'boolean', description: 'assert: expect the element visible (true) or hidden/absent (false).' },
              checked: { type: 'boolean', description: 'assert: expect a checkbox/radio checked (true) or unchecked (false).' },
              text: { type: 'string', description: 'assert: expect the element text to contain this string.' },
              count: { type: 'integer', description: 'assert: expect exactly this many elements to match the selector.' },
              url: { type: 'string', description: 'assert: expect the page URL to contain this string.' },
              full_page: { type: 'boolean', description: 'screenshot: capture the whole page instead of the viewport (default false).' },
              timeout_ms: { type: 'integer', description: 'Per-action timeout in milliseconds (default 5000, max 30000).' },
            },
          },
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            screenshot: { type: 'string', required: true },
            report: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: value.report }],
      },
      execute(args) {
        const filePath = typeof args?.file_path === 'string' ? args.file_path.trim() : ''
        if (filePath === '') throw new Error('html_preview requires file_path (a local .html file)')
        return renderHtmlPreview({
          filePath,
          width: clampInteger(args.width, 1280, 240, 3840),
          height: clampInteger(args.height, 800, 200, 2160),
          fullPage: args.full_page === true,
          waitMs: clampInteger(args.wait_ms, 800, 0, 10_000),
          actions: Array.isArray(args.actions) ? args.actions : [],
          acceptDialogs: args.accept_dialogs === true,
        })
      },
      presentCall: args => ({
        card: 'generic',
        title: `Preview ${typeof args?.file_path === 'string' ? args.file_path : ''}`,
        kind: 'other',
      }),
    }),
  ]
}

export async function apply(ctx, config) {
  const autoCompactRatio = typeof config?.autoCompactRatio === 'number' && config.autoCompactRatio > 0 && config.autoCompactRatio < 1
    ? config.autoCompactRatio
    : 0.45

  // Per-agent scoped registration (run-5 §7, fix 2): services resolve in the
  // agent's own realm. Disposers ride agent/disposed; the effect cleans the
  // map if the plugin unmounts first.
  const installed = new Map()
  const maybeInstall = (agent) => {
    if (installed.has(agent)) return
    const offs = agentTools(agent.ctx, autoCompactRatio)
      .map(tool => agent.ctx.tools.register(tool))
    installed.set(agent, () => { for (const off of offs) off() })
  }
  for (const agent of ctx.agents.list()) maybeInstall(agent)
  ctx.on('agent/created', ({ agent }) => maybeInstall(agent))
  ctx.on('agent/disposed', ({ agent }) => {
    installed.get(agent)?.()
    installed.delete(agent)
  })
  ctx.effect(() => () => {
    for (const dispose of installed.values()) dispose()
    installed.clear()
  }, 'dst-moon-agent-tools.scopedTools()')
}

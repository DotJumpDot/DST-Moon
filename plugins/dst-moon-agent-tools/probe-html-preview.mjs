/**
 * html_preview probe: renders local pages with the system browser and
 * checks the full surface — page/console errors, failed resources, broken
 * images, overflow, a clean OK run, and the action runner (fill, click,
 * type, hover, check, select, drag, document press, scroll, evaluate,
 * assert, screenshots, navigation). Also proves the loopback origin serves
 * ES modules and relative assets.
 *
 * Run: node probe-html-preview.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderHtmlPreview } from './index.js'

const root = mkdtempSync(join(tmpdir(), 'dstm-html-preview-'))
let passed = 0
const check = name => { console.log(`PASS  ${name}`); passed += 1 }

try {
  writeFileSync(join(root, 'module.js'), "document.getElementById('module-target').textContent = 'module-ok'\n")
  writeFileSync(join(root, 'style.css'), 'body { font-family: sans-serif; }\n')
  writeFileSync(join(root, 'form2.html'), '<!doctype html><html><head><title>Second page</title></head><body><h1 id="next-page">Second page</h1></body></html>\n')
  writeFileSync(join(root, 'broken.html'), `<!doctype html>
<html><head><title>Preview probe</title><link rel="stylesheet" href="style.css"></head>
<body>
  <h1>Preview probe page</h1>
  <div style="width:1600px;height:40px;background:#333">wide</div>
  <img src="missing.png" alt="missing">
  <div id="module-target">module-pending</div>
  <script type="module" src="./module.js"></script>
  <script>
    console.error('probe console error')
    setTimeout(() => { throw new Error('probe page error') }, 60)
  </script>
</body></html>
`)
  writeFileSync(join(root, 'dialog.html'), `<!doctype html>
<html><head><title>Dialog probe</title></head><body>
  <button id="confirm">delete</button><div id="result">none</div>
  <script>document.getElementById('confirm').onclick = () => { document.getElementById('result').textContent = String(confirm('Delete?')) }</script>
</body></html>
`)
  writeFileSync(join(root, 'form.html'), `<!doctype html>
<html><head><title>Form probe</title><style>#hoverme:hover { color: rgb(255, 0, 0); }</style></head>
<body>
  <input id="name" placeholder="name">
  <button id="save">Save</button>
  <div id="status">idle</div>
  <label><input id="agree" type="checkbox"> agree</label>
  <select id="color"><option value="red">red</option><option value="blue">blue</option></select>
  <ul id="items"><li>one</li><li>two</li><li>three</li></ul>
  <input id="typed"><div id="typed-count">0</div>
  <div id="hoverme">hover me</div>
  <div id="drag-source" draggable="true">drag</div>
  <div id="drop-target">drop here</div>
  <div id="key">none</div>
  <div style="height:1400px"></div>
  <a id="next" href="form2.html">next</a>
  <div id="bottom">bottom</div>
  <div id="module-target">module-pending</div>
  <script type="module" src="./module.js"></script>
  <script>
    document.getElementById('save').addEventListener('click', () => {
      const name = document.getElementById('name').value
      document.getElementById('status').textContent = 'Saved ' + name
      console.log('saved', name)
    })
    let typedKeys = 0
    document.getElementById('typed').addEventListener('keydown', () => {
      typedKeys += 1
      document.getElementById('typed-count').textContent = String(typedKeys)
    })
    document.getElementById('drag-source').addEventListener('dragstart', event => event.dataTransfer.setData('text/plain', 'dragged'))
    document.getElementById('drop-target').addEventListener('dragover', event => event.preventDefault())
    document.getElementById('drop-target').addEventListener('drop', event => {
      event.preventDefault()
      document.getElementById('drop-target').textContent = 'dropped ' + event.dataTransfer.getData('text/plain')
    })
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') document.getElementById('key').textContent = 'escaped'
    })
  </script>
</body></html>
`)

  const broken = await renderHtmlPreview({ filePath: join(root, 'broken.html'), width: 800, height: 600, waitMs: 300 })
  assert.equal(broken.ok, false, 'a page with errors/overflow must not report OK')
  assert.match(broken.report, /Preview probe/, 'title is reported')
  assert.match(broken.report, /probe page error/, 'uncaught page error is reported')
  assert.match(broken.report, /probe console error/, 'console.error is reported')
  assert.match(broken.report, /missing\.png|HTTP 404/, '404/broken image is reported')
  assert.match(broken.report, /HORIZONTAL OVERFLOW/, 'horizontal overflow is reported')
  assert.match(broken.report, /module-ok/, 'relative ES module executed over the loopback origin')
  assert.equal(existsSync(broken.screenshot), true, 'screenshot file exists')
  assert.ok(statSync(broken.screenshot).size > 1000, 'screenshot has content')
  check('broken page: errors, 404, overflow, screenshot, module origin')

  const form = await renderHtmlPreview({
    filePath: join(root, 'form.html'),
    width: 800,
    height: 600,
    waitMs: 100,
    actions: [
      { type: 'fill', selector: '#name', value: 'Ada' },
      { type: 'click', selector: '#save' },
      { type: 'assert', selector: '#status', text: 'Saved Ada' },
      { type: 'check', selector: '#agree' },
      { type: 'assert', selector: '#agree', checked: true },
      { type: 'select', selector: '#color', value: 'blue' },
      { type: 'type', selector: '#typed', value: 'hello' },
      { type: 'assert', selector: '#typed-count', text: '5' },
      { type: 'hover', selector: '#hoverme' },
      { type: 'evaluate', script: "document.querySelector('#hoverme').matches(':hover')" },
      { type: 'drag', selector: '#drag-source', to: '#drop-target' },
      { type: 'assert', selector: '#drop-target', text: 'dropped dragged' },
      { type: 'press', key: 'Escape' },
      { type: 'assert', selector: '#key', text: 'escaped' },
      { type: 'scroll', dy: 600 },
      { type: 'evaluate', script: 'window.scrollY > 400' },
      { type: 'scroll', selector: '#bottom' },
      { type: 'evaluate', script: "(() => { const r = document.querySelector('#bottom').getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight + 1 })()" },
      { type: 'screenshot' },
      { type: 'click', selector: '#next' },
      { type: 'wait_for', selector: '#next-page' },
      { type: 'wait_idle' },
      { type: 'assert', url: 'form2.html' },
    ],
  })
  assert.equal(form.ok, true, `the driven form must report OK:\n${form.report}`)
  for (const expected of [
    '1. fill #name = "Ada" — OK',
    '2. click #save — OK',
    '3. assert #status text~"Saved Ada" — OK',
    '5. assert #agree checked — OK',
    '6. select #color = "blue" — OK',
    '7. type #typed = "hello" — OK',
    '8. assert #typed-count text~"5" — OK',
    '9. hover #hoverme — OK',
    '11. drag #drag-source → #drop-target — OK',
    '12. assert #drop-target text~"dropped dragged" — OK',
    '13. press Escape — OK',
    '14. assert #key text~"escaped" — OK',
    '15. scroll page by 0,600 — OK',
    '17. scroll #bottom into view — OK',
    '20. click #next — OK',
    '22. wait for network idle — OK',
    '23. assert url~"form2.html" — OK',
  ]) {
    assert.ok(form.report.includes(expected), `missing action line: ${expected}\n${form.report}`)
  }
  assert.equal((form.report.match(/→ true/g) ?? []).length >= 3, true, `evaluate must return true for hover/scroll checks:\n${form.report}`)
  assert.match(form.report, /Console output:\n  - \[log\] saved Ada/, 'console.log is reported')
  const stepShot = /(\S+-step19\.png)/u.exec(form.report)?.[1]
  assert.ok(stepShot !== undefined && existsSync(stepShot), 'screenshot action wrote the step PNG')
  assert.equal(existsSync(form.screenshot), true, 'final screenshot after the actions exists')
  check('driven form: fill/click/check/select/type/hover/drag/press/scroll/screenshot/navigate')

  const dismissed = await renderHtmlPreview({
    filePath: join(root, 'dialog.html'),
    width: 800,
    height: 600,
    waitMs: 50,
    actions: [
      { type: 'click', selector: '#confirm' },
      { type: 'assert', selector: '#result', text: 'false' },
    ],
  })
  assert.equal(dismissed.ok, true, `dismissed dialog run must be OK:\n${dismissed.report}`)
  assert.match(dismissed.report, /Dialogs:\n  - confirm: Delete\? \(dismissed\)/, 'dismissed dialog is reported')

  const accepted = await renderHtmlPreview({
    filePath: join(root, 'dialog.html'),
    width: 800,
    height: 600,
    waitMs: 50,
    acceptDialogs: true,
    actions: [
      { type: 'click', selector: '#confirm' },
      { type: 'assert', selector: '#result', text: 'true' },
    ],
  })
  assert.equal(accepted.ok, true, `accepted dialog run must be OK:\n${accepted.report}`)
  assert.match(accepted.report, /Dialogs:\n  - confirm: Delete\? \(accepted\)/, 'accepted dialog is reported')
  check('dialogs: dismissed by default, accepted with the flag')

  const failing = await renderHtmlPreview({
    filePath: join(root, 'form.html'),
    width: 800,
    height: 600,
    waitMs: 100,
    actions: [{ type: 'click', selector: '#does-not-exist', timeout_ms: 800 }],
  })
  assert.equal(failing.ok, false, 'a failed action must not report OK')
  assert.match(failing.report, /1\. click #does-not-exist — FAILED/, 'failed action is reported')
  assert.match(failing.report, /Status: action 1 \(click #does-not-exist\) failed/, 'status names the failing action')
  assert.equal(existsSync(failing.screenshot), true, 'screenshot still exists after a failed action')
  check('failing action: reported, run stops, screenshot kept')

  rmSync(broken.screenshot, { force: true })
  rmSync(dismissed.screenshot, { force: true })
  rmSync(accepted.screenshot, { force: true })
  rmSync(form.screenshot, { force: true })
  if (stepShot !== undefined) rmSync(stepShot, { force: true })
  rmSync(failing.screenshot, { force: true })
  console.log(`\nALL PASS: ${passed} checks`)
} finally {
  rmSync(root, { recursive: true, force: true })
}

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { categories } from '../src/data/categories.js'

const { values: args } = parseArgs({
  options: {
    browser: { type: 'string', default: 'chrome' },
    tool: { type: 'string', multiple: true },
    width: { type: 'string', default: '1280' },
    height: { type: 'string', default: '800' },
    dark: { type: 'boolean', default: false },
    ext: { type: 'string' },
    out: { type: 'string', default: 'qa/options' },
    help: { type: 'boolean', short: 'h', default: false },
  },
})

if (args.help) {
  console.log(`Opens each Dev Play tool in the real options page, measures it and saves a screenshot.

  --browser B   chrome (default) or firefox
  --tool ID     only this tool (repeatable), e.g. --tool json --tool regex
  --width PX    viewport width (default 1280)
  --height PX   viewport height (default 800)
  --dark        open in dark mode
  --ext DIR     unpacked extension (default build/chrome or build/firefox)
  --out DIR     where screenshots go (default qa/options)

Chrome comes from CHROME_PATH, or the newest Playwright download in ~/Library/Caches/ms-playwright
or ~/.cache/ms-playwright. Branded Chrome ignores --load-extension, so it cannot be used.
Firefox comes from FIREFOX_PATH, or Firefox Developer Edition / Nightly.
Exits 1 when a tool is wider than the page, 2 when the probe cannot run.`)
  process.exit(0)
}

if (!['chrome', 'firefox'].includes(args.browser)) {
  console.error(`Unknown browser "${args.browser}"; use chrome or firefox`)
  process.exit(2)
}

const ids = categories.map(({ id }) => id)
const tools = args.tool ?? ids
const unknown = tools.filter((id) => !ids.includes(id))
if (unknown.length) {
  console.error(`Unknown tool ${unknown.join(', ')}; use one of ${ids.join(', ')}`)
  process.exit(2)
}

const width = Number(args.width)
const height = Number(args.height)
const CALL_TIMEOUT = 15000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const longLine = (word, n) => Array.from({ length: n }, (_, i) => `${word}${i}`).join('')
const jwtPart = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')

// long unbroken values are what push a tool wider than the page
const SEED = {
  'devplay-theme': args.dark ? 'dark' : 'light',
  'url-tools-input': `https://example.com/search?q=${longLine('a%20very%20long%20query', 20)}`,
  'qrcode-input': `https://example.com/${longLine('path', 30)}`,
  'base64-input': [
    jwtPart({ alg: 'HS256', typ: 'JWT' }),
    jwtPart({ sub: longLine('user', 20), iat: 1516239022, exp: 4102444800 }),
    'signature',
  ].join('.'),
  'json-tools-input': JSON.stringify({
    id: longLine('key', 40),
    nested: { list: Array.from({ length: 20 }, (_, i) => ({ i, url: `https://x.dev/${i}` })) },
  }),
  'mermaid-input':
    'graph TD\n  A[Start] --> B{Is it long?}\n  B -->|Yes| C[Wrap]\n  B -->|No| D[Done]',
  'text-input': longLine('UnbrokenText', 40),
  'regex-pattern': '\\w+',
  'regex-flags': 'g',
  'regex-input': `${longLine('word', 30)} ${'some words '.repeat(30)}`,
  'regex-replacement': '[$&]',
  'hash-input': longLine('hash', 40),
  'timestamp-input': '1731499200123',
  'number-base': 'hex',
  'number-base-input': 'ffffffffffffffffffffffffffffffffffffffffffffffff',
  'color-input': '#7c3aed',
}

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH
  const roots = [
    join(homedir(), 'Library/Caches/ms-playwright'),
    join(homedir(), '.cache/ms-playwright'),
  ]
  const app =
    {
      darwin: [
        'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
      ],
      linux: ['chrome-linux64/chrome', 'chrome-linux/chrome'],
    }[platform()] ?? []

  for (const root of roots.filter(existsSync)) {
    const versions = readdirSync(root)
      .filter((dir) => /^chromium-\d+$/.test(dir))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
    for (const version of versions) {
      const bin = app.map((rel) => join(root, version, rel)).find(existsSync)
      if (bin) return bin
    }
  }
  throw new Error(
    'No Chrome for Testing found. Set CHROME_PATH or run `npx playwright install chromium`.',
  )
}

function findFirefox() {
  if (process.env.FIREFOX_PATH) return process.env.FIREFOX_PATH
  const candidates =
    {
      darwin: [
        '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox',
        '/Applications/Firefox Nightly.app/Contents/MacOS/firefox',
      ],
      linux: ['/usr/bin/firefox-developer-edition', '/usr/bin/firefox-nightly'],
    }[platform()] ?? []
  const bin = candidates.find(existsSync)
  if (bin) return bin
  throw new Error('No Firefox Developer Edition or Nightly found. Set FIREFOX_PATH.')
}

function launch(bin, argv, env, pattern) {
  const child = spawn(bin, argv, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })
  const url = new Promise((resolve, reject) => {
    let buffer = ''
    const read = (chunk) => {
      buffer += chunk
      const match = buffer.match(pattern)
      if (match) resolve(match[1])
    }
    child.stdout.on('data', read)
    child.stderr.on('data', read)
    child.on('exit', (code) => reject(new Error(`Browser exited early with code ${code}`)))
    setTimeout(() => reject(new Error('Browser did not open a debugging port within 30s')), 30000)
  })
  return { child, url }
}

function stopper(child, profile) {
  return async () => {
    child.kill()
    await new Promise((r) => (child.exitCode === null ? child.once('exit', r) : r()))
    rmSync(profile, { recursive: true, force: true })
  }
}

async function connect(url, isReply, toError) {
  const ws = new WebSocket(url)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', () => reject(new Error(`Could not connect to ${url}`)))
  })
  let nextId = 1
  const pending = new Map()
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (!isReply(message)) return
    pending.get(message.id)?.(message)
    pending.delete(message.id)
  })
  const send = (method, params = {}, extra = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method}: no reply within ${CALL_TIMEOUT / 1000}s`))
      }, CALL_TIMEOUT)
      pending.set(id, (m) => {
        clearTimeout(timer)
        const error = toError(m)
        error ? reject(new Error(`${method}: ${error}`)) : resolve(m.result)
      })
      ws.send(JSON.stringify({ id, method, params, ...extra }))
    })
  return { ws, send }
}

async function chromeDriver(ext) {
  const profile = mkdtempSync(join(tmpdir(), 'dev-play-probe-'))
  const { child, url } = launch(
    findChrome(),
    [
      `--user-data-dir=${profile}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--headless=new',
      `--window-size=${width},${height}`,
      `--disable-extensions-except=${ext}`,
      `--load-extension=${ext}`,
      'about:blank',
    ],
    {},
    /DevTools listening on (ws:\S+)/,
  )
  const close = stopper(child, profile)

  try {
    const { ws, send } = await connect(
      await url,
      (m) => m.id !== undefined,
      (m) => m.error?.message,
    )

    let worker
    for (let i = 0; i < 50 && !worker; i++) {
      const { targetInfos } = await send('Target.getTargets')
      worker = targetInfos.find(
        (t) => t.type === 'service_worker' && t.url.endsWith('/service-worker-loader.js'),
      )
      if (!worker) await sleep(200)
    }
    if (!worker) throw new Error('Timed out waiting for the extension service worker')
    const base = `chrome-extension://${new URL(worker.url).host}/options.html`

    const { targetId } = await send('Target.createTarget', { url: base })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    await send('Page.enable', {}, { sessionId })
    await send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: 1, mobile: false },
      { sessionId },
    )

    const evaluate = async (expression) => {
      const result = await send(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true },
        { sessionId },
      )
      if (result.exceptionDetails)
        throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate failed')
      return result.result.value
    }

    return {
      evaluate,
      async open(tool) {
        await send('Page.navigate', { url: `${base}?category=${tool}` }, { sessionId })
      },
      async screenshot() {
        return (await send('Page.captureScreenshot', { format: 'png' }, { sessionId })).data
      },
      async close() {
        ws.close()
        await close()
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

async function firefoxDriver(ext) {
  const uuid = crypto.randomUUID()
  const profile = mkdtempSync(join(tmpdir(), 'dev-play-probe-'))
  const prefs = {
    'extensions.webextensions.uuids': JSON.stringify({ 'dev-play@paulcoding.com': uuid }),
    'browser.shell.checkDefaultBrowser': false,
    'browser.aboutwelcome.enabled': false,
    'browser.startup.homepage_override.mstone': 'ignore',
    'datareporting.policy.dataSubmissionEnabled': false,
  }
  writeFileSync(
    join(profile, 'user.js'),
    Object.entries(prefs)
      .map(([key, value]) => `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`)
      .join('\n'),
  )
  const { child, url } = launch(
    findFirefox(),
    [
      '--profile',
      profile,
      '--no-remote',
      '--headless',
      '--remote-debugging-port',
      '0',
      'about:blank',
    ],
    { MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
    /WebDriver BiDi listening on (ws:\S+)/,
  )
  const close = stopper(child, profile)

  try {
    const { ws, send } = await connect(
      `${await url}/session`,
      (m) => m.type === 'success' || m.type === 'error',
      (m) => m.type === 'error' && `${m.error}: ${m.message}`,
    )
    const evaluateIn = async (context, expression) => {
      const result = await send('script.evaluate', {
        expression,
        target: { context },
        awaitPromise: true,
      })
      if (result.type === 'exception') throw new Error(result.exceptionDetails.text)
      return result.result.value
    }

    await send('session.new', { capabilities: {} })
    await send('webExtension.install', { extensionData: { type: 'path', path: ext } })

    const chromeWindow = (await send('browsingContext.getTree', { 'moz:scope': 'chrome' }))
      .contexts[0].context
    const base = `moz-extension://${uuid}/options.html`

    // BiDi refuses to navigate to moz-extension:// URLs, so open each tool as a new tab
    let page
    const open = async (tool) => {
      const previous = page
      await evaluateIn(
        chromeWindow,
        `(() => {
          const old = gBrowser.selectedTab
          gBrowser.selectedTab = gBrowser.addTab('${base}?category=${tool}', {
            triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
          })
          if (old.linkedBrowser.currentURI.spec !== 'about:blank') gBrowser.removeTab(old)
        })()`,
      )
      page = undefined
      for (let i = 0; i < 50 && !page; i++) {
        const { contexts } = await send('browsingContext.getTree', {})
        page = contexts.find(
          (c) => c.url === `${base}?category=${tool}` && c.context !== previous,
        )?.context
        if (!page) await sleep(200)
      }
      if (!page) throw new Error(`Timed out waiting for the ${tool} page`)
    }

    // BiDi will not set the viewport of an extension page, so size the window around it
    await evaluateIn(
      chromeWindow,
      `(() => {
        const browser = gBrowser.selectedBrowser
        window.resizeTo(
          ${width} + window.outerWidth - browser.clientWidth,
          ${height} + window.outerHeight - browser.clientHeight,
        )
      })()`,
    )

    return {
      evaluate: (expression) => evaluateIn(page, expression),
      open,
      async screenshot() {
        const dataUrl = await evaluateIn(
          chromeWindow,
          `(async () => {
            const bitmap = await gBrowser.selectedBrowser.browsingContext.currentWindowGlobal
              .drawSnapshot(null, 1, 'white')
            const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas')
            canvas.width = bitmap.width
            canvas.height = bitmap.height
            canvas.getContext('2d').drawImage(bitmap, 0, 0)
            return canvas.toDataURL('image/png')
          })()`,
        )
        return dataUrl.split(',')[1]
      },
      async close() {
        ws.close()
        await close()
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

const waitForTool = `new Promise((resolve, reject) => {
  const started = Date.now()
  const check = () => {
    if (document.querySelector('main h2')) return setTimeout(() => resolve(true), 1000)
    if (Date.now() - started > 10000) return reject(new Error('the tool did not render in 10s'))
    setTimeout(check, 100)
  }
  check()
})`

const measure = `(() => {
  const doc = document.documentElement
  const main = document.querySelector('main')
  const limit = main.getBoundingClientRect().right
  const describe = (el) =>
    el.tagName.toLowerCase() + (el.className && typeof el.className === 'string'
      ? '.' + el.className.trim().split(/\\s+/).slice(0, 2).join('.')
      : '')
  const overflowing = Array.from(main.querySelectorAll('*'))
    .filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > limit + 1)
    .filter((el) => !el.closest('[class*=overflow-auto], [class*=overflow-x-auto], .ace_editor, .jsoneditor-tree'))
    .map((el) => ({ el: describe(el), right: Math.round(el.getBoundingClientRect().right) }))
  return JSON.stringify({
    title: document.querySelector('main h2')?.textContent,
    window: { width: innerWidth, height: innerHeight },
    page: { scrollWidth: doc.scrollWidth },
    main: { width: main.clientWidth, scrollWidth: main.scrollWidth, right: Math.round(limit) },
    overflowing: overflowing.slice(0, 5),
    overflowCount: overflowing.length,
  })
})()`

const ext = resolve(args.ext ?? `build/${args.browser}`)
let exitCode = 0
let driver

try {
  if (!existsSync(join(ext, 'manifest.json'))) {
    throw new Error(
      `${ext} has no manifest.json. Run \`pnpm build${args.browser === 'firefox' ? ':firefox' : ''}\` first.`,
    )
  }

  driver = await (args.browser === 'firefox' ? firefoxDriver(ext) : chromeDriver(ext))

  await driver.open('url')
  await driver.evaluate(waitForTool)
  await driver.evaluate(
    `(() => { for (const [k, v] of Object.entries(${JSON.stringify(SEED)})) localStorage.setItem(k, v) })()`,
  )

  mkdirSync(args.out, { recursive: true })
  for (const tool of tools) {
    await driver.open(tool)
    await driver.evaluate(waitForTool)
    const metrics = JSON.parse(await driver.evaluate(measure))
    const problems = [...metrics.overflowing.map(({ el, right }) => `${el} ends at ${right}px`)]
    if (metrics.page.scrollWidth > metrics.window.width)
      problems.push(`page is ${metrics.page.scrollWidth}px wide`)
    if (metrics.main.scrollWidth > metrics.main.width)
      problems.push(`main scrolls sideways (${metrics.main.scrollWidth}px)`)

    const file = resolve(args.out, `${args.browser}-${tool}.png`)
    writeFileSync(file, Buffer.from(await driver.screenshot(), 'base64'))

    if (problems.length) {
      exitCode = 1
      console.error(`✗ ${tool} (${metrics.title}): ${problems.join('; ')}`)
      if (metrics.overflowCount > metrics.overflowing.length)
        console.error(`  …and ${metrics.overflowCount - metrics.overflowing.length} more elements`)
    } else {
      console.log(`✓ ${tool} (${metrics.title}) fits in ${metrics.main.width}px`)
    }
  }
  console.log(`Screenshots: ${resolve(args.out)}`)
} catch (error) {
  console.error(error.message)
  exitCode = 2
} finally {
  await driver?.close()
}
process.exit(exitCode)

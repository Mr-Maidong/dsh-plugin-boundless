/**
 * 两条 HTTP 通道：面板（匿名 WebServer 资源）与桥（认证 fetch 路由）。
 *
 * 这些测试直接拿 `Request` 调 resource / fetch —— 和 DSH 在运行时做的事一样，
 * 所以「路由挂上了没有、白名单管不管用、桥能不能走通」在这里就能定下来，
 * 不必等插件装进 profile 再试。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { CanvasBridge } from '../src/mailbox.js'
import { apiRouteDefinitions, createPanelRoutes } from '../src/api.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(here, 'fixtures', 'app').replace(/\\/g, '/')

const CONFIG = { appRoot: FIXTURE, exportDir: '.boundless', callTimeoutMs: 1000, documents: [] }
const PLUGIN_BASE = '/plugins/boundless'
const APP_BASE = `${PLUGIN_BASE}/app`

function panelRoutes(bridge = new CanvasBridge({ log: () => {} })) {
  return {
    bridge,
    routes: createPanelRoutes({ bridge, config: CONFIG, pluginBase: PLUGIN_BASE, appBase: APP_BASE }),
  }
}

function findRoute(routes, routePath) {
  const route = routes.find((r) => r.path === routePath)
  assert.ok(route, `没有挂上路由 ${routePath}`)
  return route
}

const get = (url) => new Request(`http://127.0.0.1:63269${url}`)
const post = (url, body) => new Request(`http://127.0.0.1:63269${url}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('面板路由：入口文档是 HTML，且注入了 base', async () => {
  const { routes } = panelRoutes()
  const route = findRoute(routes, APP_BASE)
  assert.equal(route.kind, 'prefix')
  // 静态资源匿名：画板是 iframe 里的独立文档，不该依赖页面登录态。
  assert.equal(route.auth, 'anonymous')

  const response = await route.resource(get(`${APP_BASE}/index.html`))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/html/)
  const html = await response.text()
  assert.match(html, /<base href="\/plugins\/boundless\/app\/" \/>/)
  assert.match(html, /data-boundless-patch/)
})

test('面板路由：桥的端点要求登录态（不写 auth 即默认 required）', () => {
  const { routes } = panelRoutes()
  for (const path of ['/hello', '/claim', '/result', '/bye', '/health']) {
    const route = findRoute(routes, `${PLUGIN_BASE}${path}`)
    assert.equal(route.auth, undefined, `${path} 不该声明匿名`)
  }
  assert.equal(findRoute(routes, `${PLUGIN_BASE}/icon.svg`).auth, 'anonymous')
})

test('面板路由：无扩展名的前缀本身也给入口文档', async () => {
  const { routes } = panelRoutes()
  const route = findRoute(routes, APP_BASE)
  const response = await route.resource(get(`${APP_BASE}/`))
  assert.equal(response.status, 200)
  assert.match(await response.text(), /<base href=/)
})

test('面板路由：app.js 有正确的 MIME，ETag 命中回 304', async () => {
  const { routes } = panelRoutes()
  const route = findRoute(routes, APP_BASE)
  const first = await route.resource(get(`${APP_BASE}/app.js`))
  assert.equal(first.status, 200)
  assert.match(first.headers.get('content-type'), /text\/javascript/)
  const etag = first.headers.get('etag')
  assert.ok(etag)

  const second = await route.resource(new Request(`http://127.0.0.1:63269${APP_BASE}/app.js`, {
    headers: { 'if-none-match': etag },
  }))
  assert.equal(second.status, 304)
})

test('素材库接口：/plugins/boundless/icons 匿名，分类带中文名和计数，图标带 svg', async () => {
  const { routes } = panelRoutes()
  const route = findRoute(routes, `${PLUGIN_BASE}/icons`)
  assert.equal(route.auth, 'anonymous')

  const response = await route.resource(get(`${PLUGIN_BASE}/icons`))
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /application\/json/)
  const pack = await response.json()
  assert.equal(pack.name, 'Energy Icons')
  assert.equal(pack.total, 2063)
  assert.equal(pack.count, 2063)
  assert.equal(pack.icons.length, 2063)
  assert.equal(pack.categories.length, 12)
  assert.ok(pack.categories.every((c) => c.zh && c.count > 0))
  assert.equal(pack.categories.find((c) => c.id === 'climate').zh, '气候')
  assert.equal(pack.categories.reduce((n, c) => n + c.count, 0), 2063)
  assert.ok(pack.icons[0].svg.startsWith('<svg'))
  assert.ok(pack.icons.every((icon) => typeof icon.zh === 'string' && icon.zh.length > 0), '每个图标都带中文名')
  assert.equal('bold' in pack.icons[0], false, '界面用不到 bold，别把体积带进来')

  const etag = response.headers.get('etag')
  assert.ok(etag)
  const cached = await route.resource(new Request(`http://127.0.0.1:63269${PLUGIN_BASE}/icons`, {
    headers: { 'if-none-match': etag },
  }))
  assert.equal(cached.status, 304)
})

test('素材库接口：category 只回那一类，q 走和 canvas_icons 同一套检索（含中文别名）', async () => {
  const { routes } = panelRoutes()
  const route = findRoute(routes, `${PLUGIN_BASE}/icons`)
  const read = async (query) => (await route.resource(get(`${PLUGIN_BASE}/icons${query}`))).json()

  const all = await read('')
  const byCat = await read('?category=climate')
  assert.equal(byCat.count, all.categories.find((c) => c.id === 'climate').count)
  assert.ok(byCat.icons.every((icon) => icon.category === 'climate'))

  const zh = await read(`?q=${encodeURIComponent('防火')}`)
  assert.ok(zh.count > 0)
  assert.ok(zh.icons.some((icon) => icon.slug === 'wildfire'))

  const solarZh = await read(`?q=${encodeURIComponent('太阳能')}`)
  assert.ok(solarZh.icons.some((icon) => icon.slug === 'solar-panel'))
  assert.equal(solarZh.icons[0].zh.includes('太阳能'), true, '中文名命中排在前面')

  const solar = await read('?q=solar')
  const solarGen = await read('?q=solar&category=generation')
  assert.ok(solar.count >= 60, '素材库要完整结果，不截断成 30 条')
  assert.ok(solarGen.count > 0)
  assert.ok(solarGen.icons.every((icon) => icon.category === 'generation'))
  assert.ok(solarGen.count < solar.count)

  const none = await read('?q=zzzz-no-such-icon')
  assert.equal(none.count, 0)
  assert.deepEqual(none.icons, [])
})

test('面板路由：越界与未知路径都是 404', async () => {
  const { routes } = panelRoutes()
  const route = findRoute(routes, APP_BASE)
  for (const bad of ['/plugins/boundless/app/../package.json', '/plugins/boundless/app/nope.js', '/plugins/boundless/app/main.js']) {
    const response = await route.resource(get(bad))
    assert.equal(response.status, 404, `${bad} 应该是 404`)
  }
})

test('面板路由：画板目录不对时给出可读的 503', async () => {
  const bridge = new CanvasBridge({ log: () => {} })
  const routes = createPanelRoutes({
    bridge,
    config: { ...CONFIG, appRoot: path.join(here, 'fixtures', 'nope').replace(/\\/g, '/') },
    pluginBase: PLUGIN_BASE,
    appBase: APP_BASE,
  })
  const response = await findRoute(routes, APP_BASE).resource(get(`${APP_BASE}/index.html`))
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.error.code, 'app_root_missing')
  assert.match(body.error.message, /appRoot/)
})

test('面板路由：hello → 派活 → claim → result 走通', async () => {
  const { bridge, routes } = panelRoutes()
  const hello = await findRoute(routes, `${PLUGIN_BASE}/hello`).resource(post(`${PLUGIN_BASE}/hello`, {
    sessionId: 's1', canvasId: 'c1',
  }))
  assert.equal((await hello.json()).ok, true)

  const call = bridge.call({ tool: 'state', sessionId: 's1' })
  const claim = await findRoute(routes, `${PLUGIN_BASE}/claim`).resource(post(`${PLUGIN_BASE}/claim`, {
    sessionId: 's1', canvasId: 'c1', waitMs: 200,
  }))
  const { calls } = await claim.json()
  assert.equal(calls.length, 1)

  const result = await findRoute(routes, `${PLUGIN_BASE}/result`).resource(post(`${PLUGIN_BASE}/result`, {
    callId: calls[0].callId, ok: true, result: { ok: true, elements: [] },
  }))
  assert.equal((await result.json()).ok, true)
  assert.deepEqual(await call, { ok: true, elements: [] })

  const bye = await findRoute(routes, `${PLUGIN_BASE}/bye`).resource(post(`${PLUGIN_BASE}/bye`, {
    sessionId: 's1', canvasId: 'c1',
  }))
  assert.equal((await bye.json()).ok, true)
  assert.equal(bridge.status().canvases.length, 0)
})

test('面板路由：claim 缺 sessionId 回 400，坏 JSON 也回 400', async () => {
  const { routes } = panelRoutes()
  const route = findRoute(routes, `${PLUGIN_BASE}/claim`)
  const missing = await route.resource(post(`${PLUGIN_BASE}/claim`, { canvasId: 'c1' }))
  assert.equal(missing.status, 400)

  const broken = await route.resource(new Request(`http://127.0.0.1:63269${PLUGIN_BASE}/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{not json',
  }))
  assert.equal(broken.status, 400)
  assert.equal((await broken.json()).error.code, 'bad_body')
})

test('面板路由：health 报告画板目录与桥状态', async () => {
  const { bridge, routes } = panelRoutes()
  bridge.hello({ sessionId: 's1', canvasId: 'c1' })
  const body = await (await findRoute(routes, `${PLUGIN_BASE}/health`).resource(get(`${PLUGIN_BASE}/health`))).json()
  assert.equal(body.ok, true)
  assert.equal(body.appRoot, FIXTURE)
  assert.equal(body.bridge.canvases.length, 1)
})

test('面板路由：图标能取到，是 SVG', async () => {
  const { routes } = panelRoutes()
  const response = await findRoute(routes, `${PLUGIN_BASE}/icon.svg`).resource(get(`${PLUGIN_BASE}/icon.svg`))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/svg+xml')
  assert.match(await response.text(), /<svg/)
})

test('/api 路由：四条都是 POST + buffered body', () => {
  const bridge = new CanvasBridge({ log: () => {} })
  const routes = apiRouteDefinitions({ bridge })
  assert.deepEqual(routes.map((r) => r.path).sort(), [
    '/api/boundless/bye', '/api/boundless/claim', '/api/boundless/hello', '/api/boundless/result', '/api/boundless/status',
  ])
  for (const route of routes) {
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
  }
})

test('/api 路由：hello / result 的参数校验', async () => {
  const bridge = new CanvasBridge({ log: () => {} })
  const routes = apiRouteDefinitions({ bridge })
  const hello = routes.find((r) => r.path === '/api/boundless/hello')
  const bad = await hello.fetch(post('/api/boundless/hello', { sessionId: 's1' }))
  assert.equal(bad.status, 400)

  const good = await hello.fetch(post('/api/boundless/hello', { sessionId: 's1', canvasId: 'c1' }))
  assert.equal((await good.json()).ok, true)
  assert.equal(bridge.status().canvases.length, 1)

  const result = routes.find((r) => r.path === '/api/boundless/result')
  const missing = await result.fetch(post('/api/boundless/result', {}))
  assert.equal(missing.status, 400)
  const unknown = await result.fetch(post('/api/boundless/result', { callId: 'nope' }))
  assert.equal((await unknown.json()).ok, false)
})

test('/api 路由：claim 在 waitMs 内等到活', async () => {
  const bridge = new CanvasBridge({ timeoutMs: 2000, log: () => {} })
  const routes = apiRouteDefinitions({ bridge })
  bridge.hello({ sessionId: 's1', canvasId: 'c1' })

  const claim = routes.find((r) => r.path === '/api/boundless/claim')
  const pending = claim.fetch(post('/api/boundless/claim', { sessionId: 's1', canvasId: 'c1', waitMs: 1000 }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  const call = bridge.call({ tool: 'undo', sessionId: 's1' })
  const body = await (await pending).json()
  assert.equal(body.calls.length, 1)
  assert.equal(body.calls[0].tool, 'undo')

  const result = routes.find((r) => r.path === '/api/boundless/result')
  await result.fetch(post('/api/boundless/result', { callId: body.calls[0].callId, result: { ok: true } }))
  assert.deepEqual(await call, { ok: true })
  bridge.dispose()
})

test('/api 路由：bye 注销画布，status 报告桥状态', async () => {
  const bridge = new CanvasBridge({ log: () => {} })
  const routes = apiRouteDefinitions({ bridge })
  bridge.hello({ sessionId: 's1', canvasId: 'c1' })

  const bye = routes.find((r) => r.path === '/api/boundless/bye')
  assert.equal((await (await bye.fetch(post('/api/boundless/bye', { sessionId: 's1', canvasId: 'c1' }))).json()).ok, true)
  assert.equal(bridge.status().canvases.length, 0)

  const status = routes.find((r) => r.path === '/api/boundless/status')
  const body = await (await status.fetch(post('/api/boundless/status', {}))).json()
  assert.equal(body.ok, true)
  assert.deepEqual(body.bridge.canvases, [])
  bridge.dispose()
})

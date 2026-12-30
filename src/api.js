/**
 * Host 侧的浏览器接口。
 *
 * 两条通道，权限刻意不一样：
 *
 * 1. `/plugins/boundless/*`（WebServer 匿名路由）
 *    静态资源 + 面板接口。匿名是必须的：画板是嵌在 iframe 里的独立文档，
 *    它不该依赖页面里的登录态；Connection 的来源策略（Host/Origin、
 *    sec-fetch-site）照样生效，所以别的站点仍然进不来。
 *    —— 这里能做的只有「读画板前端文件」和「收发桥的消息」，动不了 Host。
 *
 * 2. `/api/boundless/*`（Connection 认证路由，principal=owner）
 *    只有页面自己的登录态能调。Agent 派活给画布时，浏览器从这里把活取走。
 *
 * 两处共用同一个 CanvasBridge 实例，所以是「谁开的面板都可以被任何一侧驱动」。
 */

import {
  CLAIM_WAIT_MS,
  backoff,
} from './mailbox.js'
import {
  inspectRoot,
  mimeFor,
  readAsset,
  readIndexDocument,
  weakEtag,
} from './assets.js'
import { readFile } from 'node:fs/promises'
import { buildIconIndex, filterIconIndex } from './icon-library.js'

/** 派发给浏览器的画布能力上限：一次调用最多带回这么多字符。 */
const MAX_CALL_RESULT_CHARS = 4 * 1024 * 1024

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

/** 素材库的 svg 包（Energy Icons）：只读盘 + 解析一次，之后都在内存里过滤。 */
const ICON_PACK_URL = new URL('../assets/energy-icons.json', import.meta.url)
let iconIndexPromise = null

function loadIconIndex() {
  if (!iconIndexPromise) {
    iconIndexPromise = readFile(ICON_PACK_URL, 'utf8')
      .then((raw) => buildIconIndex(JSON.parse(raw)))
      .catch((error) => {
        iconIndexPromise = null
        throw error
      })
  }
  return iconIndexPromise
}

/**
 * 素材库接口的返回体：分类（中文名 + 数量）+ 当前过滤结果（带 svg）。
 * 界面用不到 bold 和 licenseText，这里不带，省一半体积。
 */
async function assetLibraryPayload(q, category) {
  const index = await loadIconIndex()
  const list = filterIconIndex(index, { q, category })
  return {
    name: index.name,
    license: index.license,
    total: index.icons.length,
    count: list.length,
    categories: index.categories,
    icons: list.map((icon) => ({
      slug: icon.slug,
      name: icon.name,
      zh: icon.zh || '',
      category: icon.category,
      keywords: icon.keywords || [],
      svg: icon.svg,
    })),
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS })
}

/** 与 git-review 同款的 readJsonBody：失败不抛 500，回 400 带原因。 */
async function readJsonBody(request) {
  const text = await request.text().catch(() => '')
  if (!text.trim()) return {}
  try {
    const value = JSON.parse(text)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return { __error: '请求体必须是一个 JSON 对象' }
    }
    return value
  } catch {
    return { __error: '请求体不是合法 JSON' }
  }
}

function stringField(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 把面板的 fetch 请求处理成 Response；异常统一翻译成 JSON 错误，
 * 不让一个坏请求把整个路由打挂。
 * @param {(request: Request) => Promise<Response>} handler
 */
function guard(handler) {
  return async (request) => {
    try {
      return await handler(request)
    } catch (error) {
      return json(
        { ok: false, error: { code: 'internal', message: String(error?.message ?? error) } },
        500,
      )
    }
  }
}

/** 静态资源：ETag 命中就 304，内容类型按文件名给，永远带 no-cache 让浏览器回来问。 */
function assetResponse(asset, request) {
  const etag = weakEtag(asset.bytes)
  const inm = request.headers.get('if-none-match')
  if (inm !== null && inm === etag) {
    return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-cache' } })
  }
  return new Response(asset.bytes, {
    status: 200,
    headers: {
      'content-type': mimeFor(asset.rel),
      'cache-control': 'no-cache',
      etag,
    },
  })
}

/**
 * 面板接口（匿名路由）。
 *
 * 权限刻意分成两档：
 *   - `/app/*`（静态资源 + 入口文档）匿名：画板是嵌在 iframe 里的独立文档，
 *     不该依赖页面里的登录态；Connection 的来源策略（Host/Origin、
 *     sec-fetch-site）照样生效，别的站点仍然进不来。
 *   - 桥的端点（hello / claim / result / bye / health）要求登录态：能收发
 *     画布调用的是页面自己，不是任何一个能打开本机端口的程序。
 *
 * @param {{bridge: import('./mailbox.js').CanvasBridge, config: object, pluginBase: string, appBase: string, log: (m: string) => void}} input
 */
export function createPanelRoutes({ bridge, config, pluginBase, appBase }) {
  const routes = []
  const appPrefix = `${appBase}/`

  // ---- 入口文档 + 静态资源 ------------------------------------------------
  routes.push({
    kind: 'prefix',
    path: appBase,
    auth: 'anonymous',
    resource: guard(async (request) => {
      const pathname = new URL(request.url).pathname
      const rest = pathname === appBase || pathname === appPrefix ? '' : pathname.slice(appPrefix.length)
      if (rest === '' || rest === 'index.html') {
        const doc = await readIndexDocument(config.appRoot, appBase)
        if (doc === null) {
          return json(
            {
              ok: false,
              error: {
                code: 'app_root_missing',
                message: `找不到无边画板的 index.html：${config.appRoot}。请把 appRoot 指到画板目录（含 index.html / app.js / app.css）。`,
              },
            },
            503,
          )
        }
        const inm = request.headers.get('if-none-match')
        if (inm !== null && inm === doc.etag) {
          return new Response(null, { status: 304, headers: { etag: doc.etag, 'cache-control': 'no-cache' } })
        }
        return new Response(doc.bytes, {
          status: 200,
          headers: { 'content-type': mimeFor('x.html'), 'cache-control': 'no-cache', etag: doc.etag },
        })
      }
      const asset = await readAsset(config.appRoot, rest)
      if (asset === null) return new Response(null, { status: 404 })
      return assetResponse(asset, request)
    }),
  })

  // ---- 插件图标（插件管理页用） -------------------------------------------
  routes.push({
    kind: 'exact',
    path: `${pluginBase}/icon.svg`,
    auth: 'anonymous',
    resource: guard(async () => {
      const { BOUNDLESS_ICON_SVG } = await import('./icon.js')
      const bytes = Buffer.from(BOUNDLESS_ICON_SVG, 'utf8')
      return new Response(bytes, {
        status: 200,
        headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-cache', etag: weakEtag(bytes) },
      })
    }),
  })

  // ---- 素材库（画板左侧第二栏）--------------------------------------------
  // 画板自带的「组件库」被桥换成插件内置的素材库；数据来自用户给的 Energy Icons
  // 图标包，分类与检索和 canvas_icons 共用同一套索引（中文别名也照常生效）。
  // 匿名：和 /app 一样，是画板文档自己的同源请求。
  routes.push({
    kind: 'exact',
    path: `${pluginBase}/icons`,
    auth: 'anonymous',
    resource: guard(async (request) => {
      const url = new URL(request.url)
      const payload = await assetLibraryPayload(
        url.searchParams.get('q') || '',
        url.searchParams.get('category') || '',
      )
      const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
      const etag = weakEtag(bytes)
      if (request.headers.get('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { etag, 'cache-control': 'no-cache' } })
      }
      return new Response(bytes, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache', etag },
      })
    }),
  })

  // ---- 桥：登记 / 注销 / 取活 / 交回执 ------------------------------------
  // 这几个端点不上 auth 字段：WebServer 的默认策略就是 `required`，
  // 也就是必须有页面登录态才谈得上收发画布调用。
  routes.push({
    kind: 'exact',
    path: `${pluginBase}/hello`,
    resource: guard(async (request) => {
      const body = await readJsonBody(request)
      if (typeof body.__error === 'string') return json({ ok: false, error: { code: 'bad_body', message: body.__error } }, 400)
      const sessionId = stringField(body.sessionId)
      const canvasId = stringField(body.canvasId)
      if (!sessionId || !canvasId) {
        return json({ ok: false, error: { code: 'bad_args', message: 'hello 需要 sessionId 与 canvasId' } }, 400)
      }
      bridge.hello({ sessionId, canvasId, title: stringField(body.title) })
      return json({ ok: true, canvasId, pollMs: CLAIM_WAIT_MS })
    }),
  })

  routes.push({
    kind: 'exact',
    path: `${pluginBase}/claim`,
    resource: guard(async (request) => {
      const body = await readJsonBody(request)
      if (typeof body.__error === 'string') return json({ ok: false, error: { code: 'bad_body', message: body.__error } }, 400)
      const sessionId = stringField(body.sessionId)
      const canvasId = stringField(body.canvasId)
      const waitMs = Math.max(0, Math.min(Number(body.waitMs) || 0, CLAIM_WAIT_MS))
      if (!sessionId) {
        return json({ ok: false, error: { code: 'bad_args', message: 'claim 需要 sessionId' } }, 400)
      }
      const { calls } = await bridge.claim({ sessionId, canvasId, waitMs })
      return json({ ok: true, calls })
    }),
  })

  routes.push({
    kind: 'exact',
    path: `${pluginBase}/result`,
    resource: guard(async (request) => {
      const body = await readJsonBody(request)
      if (typeof body.__error === 'string') return json({ ok: false, error: { code: 'bad_body', message: body.__error } }, 400)
      const callId = stringField(body.callId)
      if (!callId) return json({ ok: false, error: { code: 'bad_args', message: 'result 需要 callId' } }, 400)
      const payload = body.ok === false
        ? { error: { message: stringField(body.error) || '画布执行失败', code: 'canvas_error' } }
        : { result: body.result }
      const accepted = bridge.settle({ callId, canvasId: stringField(body.canvasId), ...payload })
      return json({ ok: accepted })
    }),
  })

  routes.push({
    kind: 'exact',
    path: `${pluginBase}/bye`,
    resource: guard(async (request) => {
      const body = await readJsonBody(request)
      const sessionId = stringField(body.sessionId)
      const canvasId = stringField(body.canvasId)
      if (sessionId && canvasId) bridge.bye({ sessionId, canvasId })
      return json({ ok: true })
    }),
  })

  // ---- 诊断：面板自己显示「画板目录是否可用」 -----------------------------
  routes.push({
    kind: 'exact',
    path: `${pluginBase}/health`,
    resource: guard(async () => {
      const root = await inspectRoot(config.appRoot)
      return json({
        ok: root.ok,
        appRoot: config.appRoot,
        detail: root.detail,
        missing: root.missing,
        bridge: bridge.status(),
      })
    }),
  })

  return routes
}

/**
 * `/api` 通道：浏览器（面板）从这里取活、交回执。
 * 这些端点是认证的 —— 没有页面登录态，浏览器拿不到它们。
 * @param {{bridge: import('./mailbox.js').CanvasBridge}} input
 */
export function apiRouteDefinitions({ bridge }) {
  const post = (path, handler) => ({
    path,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const body = await readJsonBody(request)
      if (typeof body.__error === 'string') {
        return json({ ok: false, error: { code: 'bad_body', message: body.__error } }, 400)
      }
      return handler(body)
    },
  })

  return [
    post('/api/boundless/claim', async (body) => {
      const sessionId = stringField(body.sessionId)
      if (!sessionId) return json({ ok: false, error: { code: 'bad_args', message: 'claim 需要 sessionId' } }, 400)
      const waitMs = Math.max(0, Math.min(Number(body.waitMs) || 0, CLAIM_WAIT_MS))
      const { calls } = await bridge.claim({
        sessionId,
        canvasId: stringField(body.canvasId),
        waitMs,
      })
      return json({ ok: true, calls })
    }),

    post('/api/boundless/result', async (body) => {
      const callId = stringField(body.callId)
      if (!callId) return json({ ok: false, error: { code: 'bad_args', message: 'result 需要 callId' } }, 400)
      const payload = body.ok === false
        ? { error: { message: stringField(body.error) || '画布执行失败', code: stringField(body.code) || 'canvas_error' } }
        : { result: body.result }
      const accepted = bridge.settle({ callId, canvasId: stringField(body.canvasId), ...payload })
      return json({ ok: accepted })
    }),

    post('/api/boundless/hello', async (body) => {
      const sessionId = stringField(body.sessionId)
      const canvasId = stringField(body.canvasId)
      if (!sessionId || !canvasId) {
        return json({ ok: false, error: { code: 'bad_args', message: 'hello 需要 sessionId 与 canvasId' } }, 400)
      }
      bridge.hello({ sessionId, canvasId, title: stringField(body.title) })
      return json({ ok: true, canvasId, pollMs: CLAIM_WAIT_MS, retryMs: backoff(1) })
    }),

    post('/api/boundless/bye', async (body) => {
      const sessionId = stringField(body.sessionId)
      const canvasId = stringField(body.canvasId)
      if (sessionId && canvasId) bridge.bye({ sessionId, canvasId })
      return json({ ok: true })
    }),

    post('/api/boundless/status', async () => json({ ok: true, bridge: bridge.status() })),
  ]
}

export { MAX_CALL_RESULT_CHARS }

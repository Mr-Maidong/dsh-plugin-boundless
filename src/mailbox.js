/**
 * 画布桥：把 Host 侧的 `canvas_*` 工具调用送到浏览器里那块**已经打开的**画布上。
 *
 * 为什么是桥而不是 Host 自己维护一份模型：
 *   画板的状态、撤销历史、IndexedDB 存档都在页面里。Host 再存一份模型，
 *   两边就会各说各话。所以 Host 只做「传话 + 等结果」，唯一的真相仍在画布里：
 *   与用鼠标画出来的效果完全一致，`⌘Z` 也照样能撤。
 *
 * 协议（四个 HTTP 端点，见 src/api.js）：
 *   claim   浏览器长轮询取活 —— 有活立刻给，没活挂住最多 `waitMs` 毫秒
 *   result  浏览器交回执
 *   hello   面板连上 / 心跳，登记自己这块画布（浮窗开不开都在心跳）
 *   bye     面板关闭 / 页面卸载，注销
 *
 * 一个 Session 一块画布（面板）。用户开两个标签页时，同一 Session 会有两个
 * 画布登记，`choose()` 取最近心跳的那个；心跳停止超过 `staleMs` 就当作没了。
 */

/** 一次 claim 最多带走几条活，避免一次回执太大。 */
const MAX_BATCH = 8

/** 多久没心跳就算这块画布没了。 */
const STALE_MS = 60_000

/** 一个 Session 最多记几块画布。 */
const MAX_CANVASES_PER_SESSION = 8

function backoff(attempt) {
  return Math.min(400 * 2 ** Math.min(attempt, 4), 3000)
}

/** 生成短 id：够用即可，不做密码学用途。 */
function uid(prefix) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * @typedef {object} CanvasEntry
 * @property {string} canvasId 浏览器侧生成的 id
 * @property {string} sessionId DSH Session id
 * @property {string} [title] 用户给这块画布起的名字（画布名，可空）
 * @property {number} lastSeen 最近一次心跳
 */

/** 一块画布登记的台账。 */
export class CanvasRegistry {
  constructor({ log = () => {} } = {}) {
    /** @type {Map<string, Map<string, CanvasEntry>>} sessionId → canvasId → entry */
    this.bySession = new Map()
    this.log = log
  }

  /** 登记（或刷新）一块画布。 */
  register({ sessionId, canvasId, title }) {
    if (!sessionId || !canvasId) return null
    let group = this.bySession.get(sessionId)
    if (!group) {
      group = new Map()
      this.bySession.set(sessionId, group)
    }
    const existing = group.get(canvasId)
    const entry = {
      canvasId,
      sessionId,
      title: typeof title === 'string' && title.trim() ? title.trim() : existing?.title,
      lastSeen: Date.now(),
    }
    group.set(canvasId, entry)
    // 同一 Session 里攒太多（反复开关面板）时，先丢最旧的。
    if (group.size > MAX_CANVASES_PER_SESSION) {
      const oldest = [...group.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0]
      group.delete(oldest.canvasId)
    }
    return entry
  }

  /** 注销一块画布。 */
  unregister(sessionId, canvasId) {
    const group = this.bySession.get(sessionId)
    if (!group) return false
    const removed = group.delete(canvasId)
    if (group.size === 0) this.bySession.delete(sessionId)
    return removed
  }

  /** 清掉超时没心跳的登记。 */
  prune(now = Date.now()) {
    for (const [sessionId, group] of this.bySession) {
      for (const [canvasId, entry] of group) {
        if (now - entry.lastSeen > STALE_MS) group.delete(canvasId)
      }
      if (group.size === 0) this.bySession.delete(sessionId)
    }
  }

  /** 当前活着的画布清单。 */
  list(now = Date.now()) {
    this.prune(now)
    return [...this.bySession.values()].flatMap((group) => [...group.values()])
  }

  /**
   * 给一次工具调用挑一块画布。
   *
   * 优先同一个 Session（Agent 正在跟用户说话，用户刚打开的那块画布就是它），
   * 其次任何一块活着的（用户可能在别的会话面板里画）。
   * @param {{sessionId?: string}} preference
   * @returns {CanvasEntry | null}
   */
  choose(preference = {}) {
    this.prune()
    const { sessionId } = preference
    if (sessionId) {
      const group = this.bySession.get(sessionId)
      if (group && group.size > 0) return freshest(group)
    }
    const all = this.list()
    if (all.length === 0) return null
    return all.sort((a, b) => b.lastSeen - a.lastSeen)[0]
  }
}

function freshest(group) {
  return [...group.values()].sort((a, b) => b.lastSeen - a.lastSeen)[0]
}

/**
 * 一个 Session 的待办队列 + 长轮询等待者。
 *
 * 刻意做得朴素：一条活一个 Promise，claim 取走，result 兑现。没有重试队列、
 * 没有持久化 —— 面板关掉这一次调用就该失败，不该在后台偷偷补上。
 */
class SessionBridge {
  constructor() {
    /** @type {Array<{callId: string, tool: string, args: unknown, queuedAt: number}>} */
    this.queue = []
    /** @type {Array<() => void>} */
    this.waiters = []
  }

  /** 有活来了 / 有人走了，都把挂着的长轮询叫醒一次。 */
  wake() {
    const waiters = this.waiters
    this.waiters = []
    for (const resolve of waiters) resolve()
  }

  /** 挂起直到有活、有人来取，或超时。 */
  wait(waitMs) {
    if (this.queue.length > 0) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(onWake)
        if (index >= 0) this.waiters.splice(index, 1)
        resolve()
      }, Math.max(0, waitMs))
      const onWake = () => {
        clearTimeout(timer)
        resolve()
      }
      this.waiters.push(onWake)
    })
  }

  /** 取走最多 MAX_BATCH 条活。 */
  take() {
    return this.queue.splice(0, MAX_BATCH)
  }
}

/**
 * 桥本体：登记台账 + 每 Session 的队列 + 一次调用的等待。
 */
export class CanvasBridge {
  /**
   * @param {{timeoutMs?: number, log?: (message: string) => void}} [options]
   */
  constructor({ timeoutMs = 60_000, log = () => {} } = {}) {
    this.registry = new CanvasRegistry({ log })
    this.timeoutMs = timeoutMs
    this.log = log
    /** @type {Map<string, SessionBridge>} */
    this.bridges = new Map()
    /** @type {Map<string, {resolve: (value: unknown) => void, reject: (error: Error) => void, timer: NodeJS.Timeout, tool: string, canvasId: string}>} */
    this.pending = new Map()
    /** 统计：给 canvas_status 用。 */
    this.stats = { calls: 0, done: 0, failed: 0 }
  }

  bridgeFor(sessionId) {
    let bridge = this.bridges.get(sessionId)
    if (!bridge) {
      bridge = new SessionBridge()
      this.bridges.set(sessionId, bridge)
    }
    return bridge
  }

  /** 面板连上 / 心跳（浮窗开不开都在心跳）。 */
  hello({ sessionId, canvasId, title }) {
    const entry = this.registry.register({ sessionId, canvasId, title })
    if (entry) this.bridgeFor(sessionId).wake()
    return entry
  }

  /** 面板关闭 / 页面卸载。 */
  bye({ sessionId, canvasId }) {
    const removed = this.registry.unregister(sessionId, canvasId)
    // 把还挂在长轮询上的请求叫醒，让浏览器立刻知道「没活了」而不是干等。
    this.bridgeFor(sessionId).wake()
    return removed
  }

  /**
   * 浏览器来取活。没有活就挂住 `waitMs` 毫秒。
   * @returns {Promise<{calls: Array<{callId: string, tool: string, args: unknown}>}>}
   */
  async claim({ sessionId, waitMs = 0, canvasId }) {
    if (!sessionId) return { calls: [] }
    if (canvasId) this.registry.register({ sessionId, canvasId })
    const bridge = this.bridgeFor(sessionId)
    if (bridge.queue.length === 0 && waitMs > 0) await bridge.wait(waitMs)
    return {
      calls: bridge.take().map(({ callId, tool, args }) => ({ callId, tool, args })),
    }
  }

  /**
   * 浏览器交回执。
   * @param {{callId: string, result?: unknown, error?: {message?: string, code?: string}}} input
   */
  settle({ callId, result, error, canvasId }) {
    const waiter = this.pending.get(callId)
    if (!waiter) return false
    this.pending.delete(callId)
    clearTimeout(waiter.timer)
    if (canvasId) this.registry.register({ sessionId: waiter.sessionId, canvasId })
    if (error) {
      this.stats.failed += 1
      const message = typeof error.message === 'string' && error.message ? error.message : '画布返回了一个错误'
      const failure = new Error(message)
      failure.code = typeof error.code === 'string' && error.code ? error.code : 'canvas_error'
      waiter.reject(failure)
    } else {
      this.stats.done += 1
      waiter.resolve(result)
    }
    return true
  }

  /**
   * Host 侧发起一次画布调用：排队 → 等浏览器取走 → 等回执。
   *
   * 没有画布时立刻失败（不占着工具超时干等），错误里带上怎么把画布打开。
   * @param {{tool: string, args?: unknown, sessionId?: string, timeoutMs?: number}} input
   */
  async call({ tool, args, sessionId, timeoutMs }) {
    const target = this.registry.choose({ sessionId })
    if (!target) {
      const error = new Error(
        '现在没有任何打开的画布。请让用户在会话页头点「画板」按钮打开无边画板，再试一次。',
      )
      error.code = 'no_canvas'
      throw error
    }
    const callId = uid('c')
    const bridge = this.bridgeFor(target.sessionId)
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.timeoutMs
    this.stats.calls += 1

    const settled = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(callId)
        this.stats.failed += 1
        const error = new Error(
          `画布 ${limit} 毫秒内没有回话（${tool}）。面板可能刚被关掉或页面在忙；`
            + '重试一次，或先读一次 canvas_state 看看画布还在不在。',
        )
        error.code = 'timeout'
        reject(error)
      }, limit)
      // timer.unref()：工具等超时不该拖着 Node 进程不让退出。
      if (typeof timer.unref === 'function') timer.unref()
      this.pending.set(callId, {
        resolve,
        reject,
        timer,
        tool,
        sessionId: target.sessionId,
        canvasId: target.canvasId,
      })
    })

    bridge.queue.push({ callId, tool, args: args ?? {}, queuedAt: Date.now() })
    bridge.wake()
    this.log(`boundless: 派发 ${tool} → 画布 ${target.canvasId}（session ${target.sessionId}）`)
    return settled
  }

  /** 关掉桥：把所有等着的调用一次性失败掉，不要吊死在卸载上。 */
  dispose() {
    for (const [callId, waiter] of this.pending) {
      clearTimeout(waiter.timer)
      const error = new Error('画板插件已卸载，这次画布调用没有完成')
      error.code = 'plugin_unloaded'
      waiter.reject(error)
      this.pending.delete(callId)
    }
    for (const bridge of this.bridges.values()) bridge.wake()
    this.bridges.clear()
    this.registry.bySession.clear()
  }

  /** 给 canvas_status / 面板用的一份快照。 */
  status() {
    const canvases = this.registry.list()
    return {
      canvases: canvases.map((entry) => ({
        canvasId: entry.canvasId,
        sessionId: entry.sessionId,
        title: entry.title ?? null,
        idleMs: Date.now() - entry.lastSeen,
      })),
      pending: this.pending.size,
      stats: { ...this.stats },
    }
  }
}

/** 长轮询的上限与建议值，被 api.js 与 client.js 共用。 */
export const CLAIM_WAIT_MS = 25_000

/** 指数退避，浏览器轮询出错时用。 */
export { backoff }

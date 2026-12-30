/**
 * 插件对外的服务：面板、Agent 工具都只跟它说话。
 *
 * 它把三件事捏成一份稳定的形状：
 *   - 桥（谁在画、有没有画布、这次调用成功了没有）
 *   - 配置（appRoot / 超时 / 导出目录）
 *   - 磁盘体检（appRoot 里画板资源齐不齐）
 *
 * `status()` 刻意是**同步**的：工具在执行路径上要知道「现在有没有画布」，
 * 不该为了读一次目录去 await。体检结果由 `health()` 刷新到缓存，
 * `status()` 读缓存 —— 插件加载时和面板打开时各刷一次就够了。
 */

import { CanvasBridge } from './mailbox.js'
import { inspectRoot } from './assets.js'

/** 磁盘体检的缓存时长：画板目录不会秒级变化。 */
const HEALTH_TTL_MS = 5000

export class CanvasService {
  /**
   * @param {{config: object, logger: object}} input
   */
  constructor({ config, logger }) {
    this.config = config
    this.logger = logger
    this.bridge = new CanvasBridge({
      timeoutMs: config.callTimeoutMs,
      log: (message) => logger?.info?.(message),
    })
    /** @type {{ok: boolean, detail: string, missing: string[]} | null} */
    this.healthValue = null
    this.healthAt = 0
    /** @type {Promise<object> | null} 并发体检只留一次。 */
    this.healthInFlight = null
  }

  /** 画板目录体检；带 TTL 缓存，`refresh` 强制重读。 */
  async health({ refresh = false } = {}) {
    const now = Date.now()
    if (!refresh && this.healthValue !== null && now - this.healthAt < HEALTH_TTL_MS) {
      return this.healthValue
    }
    if (this.healthInFlight !== null) return await this.healthInFlight
    this.healthInFlight = inspectRoot(this.config.appRoot)
      .then((value) => {
        this.healthValue = value
        this.healthAt = Date.now()
        return value
      })
      .catch((error) => {
        const value = {
          ok: false,
          missing: [],
          detail: `读不到画板目录 ${this.config.appRoot}：${String(error?.message ?? error)}`,
        }
        this.healthValue = value
        this.healthAt = Date.now()
        return value
      })
      .finally(() => {
        this.healthInFlight = null
      })
    return await this.healthInFlight
  }

  /** 上次体检的结论；还没体检过就报「未知」。 */
  cachedHealth() {
    return this.healthValue ?? { ok: false, missing: [], detail: `还没检查过画板目录 ${this.config.appRoot}` }
  }

  /** 一份给工具与面板看的同步快照。 */
  status() {
    const bridge = this.bridge.status()
    const health = this.cachedHealth()
    return {
      canvasOpen: bridge.canvases.length > 0,
      canvases: bridge.canvases,
      pending: bridge.pending,
      stats: bridge.stats,
      appRoot: this.config.appRoot,
      appRootOk: health.ok,
      detail: health.detail,
    }
  }

  /**
   * 发起一次画布调用：桥 → 浏览器 → 回执。
   *
   * 失败一律抛带有 `code` 的 Error（`no_canvas` / `timeout` / 画板自己的错误码），
   * 工具层会把它变成工具错误，面板层会把它变成一句提示。
   * @param {{tool: string, args?: unknown, sessionId?: string}} input
   */
  async call({ tool, args, sessionId }) {
    return await this.bridge.call({ tool, args, sessionId })
  }

  /** 插件卸载：把所有等着的调用一次性失败掉。 */
  dispose() {
    this.bridge.dispose()
  }
}

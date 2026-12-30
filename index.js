/**
 * dsh-plugin-boundless 的 Host 入口。
 *
 * 激活时做四件事，全部用 `ctx.effect` 注册，插件卸载 / profile 变更时自动回收：
 *   1. 按 config 装配服务（不碰网络、不碰磁盘）；
 *   2. 注册 `canvas_* 工具（画布的开与关都由用户决定，工具只负责驱动已经打开的画布）；
 *   3. 在 WebServer 上挂 `/plugins/boundless/*`：把无边画板这一份纯静态前端
 *      连同面板接口一起发给浏览器（匿名路由 —— 画板是 iframe 里的独立文档，
 *      不该依赖页面登录态；Connection 的来源策略照样生效）；
 *   4. 在 Connection 的 `/api` 通道上挂 `/api/boundless/*`：面板从这里取活、
 *      交回执，这些端点是认证的，只有页面自己的登录态能调。
 *
 * 不把画板源码拷进插件、也不重写画板：见 src/assets.js 顶部的说明。
 */

import { normalizeConfig } from './src/config.js'
import { CanvasService } from './src/service.js'
import { registerTools } from './src/tools-host.js'
import { apiRouteDefinitions, createPanelRoutes } from './src/api.js'

/** 浏览器侧的静态与前缀：`/plugins/boundless/app/` 就是那块画布。 */
export const PLUGIN_BASE = '/plugins/boundless'
export const APP_BASE = `${PLUGIN_BASE}/app`

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} config 插件行的 config（原样传入，由 src/config.js 归一化）
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const logger = ctx.logger('boundless')
  for (const warning of settings.warnings) logger.warn(warning)

  const service = new CanvasService({ config: settings, logger })
  ctx.effect(() => () => service.dispose(), 'boundless: bridge')

  registerTools(ctx, { service, config: settings, logger })

  // 面板与静态资源。没有 WebServer 的 headless profile 里这段自动不生效，
  // 工具照常可用（只是永远等不到画布）。
  ctx.inject(['webServer'], (scope) => {
    for (const route of createPanelRoutes({
      bridge: service.bridge,
      config: settings,
      pluginBase: PLUGIN_BASE,
      appBase: APP_BASE,
    })) {
      scope.effect(() => scope.webServer.register(route), `boundless: ${route.kind} ${route.path}`)
    }
    logger.info(`命令行接口已挂载：${APP_BASE}/（画板目录 ${settings.appRoot}）`)
  })

  // 桥的认证通道：浏览器从这里取活。
  ctx.inject(['connection'], (scope) => {
    for (const route of apiRouteDefinitions({ bridge: service.bridge })) {
      scope.effect(() => scope.connection.fetch.register(route), `boundless: ${route.path}`)
    }
  })

  // 起手就把画板目录体检一遍：配置写错时，插件日志里立刻能看到原因，
  // 而不是等用户点开面板才发现是白屏。
  service.health({ refresh: true })
    .then((health) => {
      if (health.ok) logger.info(health.detail)
      else logger.warn(health.detail)
    })
    .catch((error) => logger.warn(`画板目录体检失败：${String(error?.message ?? error)}`))

  logger.info(
    '插件已加载：会话页头的「画板」按钮打开无边画板；'
      + 'Agent 用 canvas_status / canvas_help / canvas_call / canvas_export 驱动同一块画布',
  )

  return service
}

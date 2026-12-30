/**
 * 插件配置的归一化。
 *
 * 配置有三个来源，优先级从高到低：
 * 1. profile 的 `cordis.patch.yml` 里 `- id: boundless` 这一行（用户改的就写这里）；
 * 2. 本插件 `cordis.patch.yml` 的默认值；
 * 3. 下面的兜底值 —— 缺字段时不能让插件起不来。
 *
 * 这里只做「把任意输入变成可信结构」这一件事，不碰网络、不碰文件。
 */

/** 没有配置 appRoot 时，按这个顺序找无边画板的目录。 */
export const DEFAULT_APP_ROOT_HINTS = [
  'D:/Workbase/AgentBase/archboard',
  'D:/Workbase/archboard',
]

/** 配置兜底值。改默认值请同时改这里的注释与 `cordis.patch.yml`。 */
export const DEFAULTS = {
  appRoot: '',
  exportDir: '.boundless',
  callTimeoutMs: 60000,
  documents: [],
}

function asString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function asPositiveInt(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.round(n), 10 * 60 * 1000)
}

/**
 * 把插件行的原始 config 归一化成运行时用的结构。
 * @param {unknown} raw
 * @returns {{appRoot: string, exportDir: string, callTimeoutMs: number, documents: string[], warnings: string[]}}
 */
export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const warnings = []

  let appRoot = asString(input.appRoot)
  if (!appRoot) {
    appRoot = DEFAULT_APP_ROOT_HINTS[0]
    warnings.push(
      `未配置 appRoot，按默认路径 ${appRoot} 读取无边画板；`
        + '要换目录请在 profile 的 cordis.patch.yml 里覆盖 - id: boundless 的 appRoot。',
    )
  }
  // 统一成 posix 风格的分隔符：配置里写反斜杠的人比写正斜杠的多。
  appRoot = appRoot.replace(/\\/g, '/').replace(/\/+$/, '')

  const exportDir = asString(input.exportDir) || DEFAULTS.exportDir

  const documents = Array.isArray(input.documents)
    ? input.documents.map(asString).filter(Boolean)
    : []

  return {
    appRoot,
    exportDir,
    callTimeoutMs: asPositiveInt(input.callTimeoutMs, DEFAULTS.callTimeoutMs),
    documents,
    warnings,
  }
}

/**
 * 工具的注册口 + Host 侧能力（读盘、落盘、Session 工作目录）。
 *
 * 拆成两个模块是为了让 src/tools.js 保持「纯」：那边只有 schema 与流程，
 * 能在 `node --test` 里直接跑；node: 内置依赖都关在这里。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { buildToolDefinitions, toPlainJson } from './tools.js'
import { readHelpDocument } from './assets.js'
import { createIconLibrary } from './icon-library.js'

/** 插件内置图标库（Energy Icons，assets/energy-icons.json）：第一次用到才读盘。 */
const iconLibrary = createIconLibrary(new URL('../assets/energy-icons.json', import.meta.url))

/** 文件名里允许留下的字符：中英文、数字、点、横线。 */
function safeFileName(name) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  if (typeof name !== 'string' || !name.trim()) return `boundless-${stamp}`
  return name.trim().replace(/[^\w\u4e00-\u9fa5.-]+/g, '-').slice(0, 60)
}

/**
 * 导出目录基准：优先 Session 的工作目录（用户以为「相对路径」相对的那个目录），
 * 拿不到就退回进程当前目录。
 */
async function resolveCwd({ ctx, exec, logger }) {
  const workingDirectory = ctx?.get?.('workingDirectory')
  if (workingDirectory && typeof workingDirectory.ensure === 'function' && exec?.agent) {
    try {
      const cwd = await workingDirectory.ensure(exec.agent, exec.signal)
      if (typeof cwd === 'string' && cwd) return cwd
    } catch (error) {
      logger?.warn?.(`取 Session 工作目录失败，回退进程目录：${String(error?.message ?? error)}`)
    }
  }
  return process.cwd()
}

/**
 * 注册 `canvas_*` 工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{service: object, config: object, logger: object}} input
 */
export function registerTools(ctx, { service, config, logger }) {
  const tools = ctx.get('tools')
  if (!tools || typeof tools.register !== 'function') {
    logger.warn('tools 服务不可用，跳过 canvas_* 工具注册')
    return
  }

  const savePng = async (bytes, { name, exec }) => {
    const base = config.exportDir || '.boundless'
    const cwd = await resolveCwd({ ctx, exec, logger })
    const dir = path.isAbsolute(base) ? base : path.resolve(cwd, base)
    await mkdir(dir, { recursive: true })
    const target = path.join(dir, `${safeFileName(name)}.png`)
    await writeFile(target, bytes)
    return { path: target }
  }

  // canvas_help 在没有画布时回落到磁盘上的接口文档：查字段这件事不该被
  // 「插件还没连上」挡住。读盘失败就返回 null，由工具自己给出说明。
  const readHelp = async () => {
    try {
      return await readHelpDocument(config.appRoot)
    } catch (error) {
      logger?.warn?.(`读画板接口文档失败：${String(error?.message ?? error)}`)
      return null
    }
  }

  // canvas_call 里 icon 写 "@icons/tree.svg"（或 "file:…"）时，从这里读盘并内联成
  // data URL。相对路径按 Session 工作目录解析（和导出目录同一个基准）。
  const ICON_MIME = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  }
  const ICON_MAX_BYTES = 512 * 1024
  const readIcon = async (ref, exec) => {
    const cwd = await resolveCwd({ ctx, exec, logger })
    const target = path.isAbsolute(ref) ? ref : path.resolve(cwd, ref)
    const ext = path.extname(target).toLowerCase()
    const mime = ICON_MIME[ext]
    if (!mime) {
      throw new Error(`不支持的图标格式「${ext || '无扩展名'}」（支持 svg / png / jpg / webp / gif）`)
    }
    const bytes = await readFile(target)
    if (bytes.byteLength > ICON_MAX_BYTES) {
      throw new Error(`文件过大（${bytes.byteLength} 字节，上限 ${ICON_MAX_BYTES}）`)
    }
    return `data:${mime};base64,${bytes.toString('base64')}`
  }

  const definitions = buildToolDefinitions({ service, config, savePng, readHelp, readIcon, iconLibrary })
  for (const definition of definitions) {
    const execute = definition.execute
    // 注册口统一兜一层：任何工具都不许把 undefined / NaN 回传给 Host 校验。
    const guarded = {
      ...definition,
      execute: async (...args) => toPlainJson(await execute(...args)),
    }
    ctx.effect(() => tools.register(guarded), `boundless: tool ${definition.name}`)
  }
  logger.info(`已注册 ${definitions.length} 个画布工具：${definitions.map((d) => d.name).join('、')}`)
}

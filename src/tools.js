/**
 * Agent 工具：`canvas_*`。
 *
 * 这五个工具与面板上的按钮走同一条路（src/mailbox.js 的桥），没有第二条实现：
 * 模型画出来的东西和用鼠标画出来的完全一样，撤销历史、存档也一样。
 *
 * 为什么不是「每个画布动作一个工具」：
 *   无边画板自己的控制台接口有 28 个动作，字段契约还带按元素类型的枚举与范围。
 *   全铺成 DSH 工具会让每一轮的工具表都背上几十个 schema。这里只留一个
 *   `canvas_call`，动作名与参数原样透传给 `window.archboard.call(tool, args)` ——
 *   画板自己就会校验字段、返回 `warnings` 与 `clamped`，DSH 这层不必复述一遍。
 *   要字段表就 `canvas_help({ type: 'card' })`，那是画板的权威来源。
 *
 * 这个模块保持「纯」：不 import node: 内置模块；`savePng` 与 `readHelp`
 * 都由 Host 侧注入。这样它既能在 DSH 里跑，也能在 `node --test` 里直接测。
 */

const OBJECT_OUTPUT = { type: 'object' }

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** 与 git-review 同款：丢掉 undefined / 函数，NaN 与 Infinity 变 null。 */
export function toPlainJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map((item) => toPlainJson(item ?? null))
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'object') {
    const plain = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === 'function') continue
      plain[key] = toPlainJson(item)
    }
    return plain
  }
  return null
}

export const NO_CANVAS_HINT =
  '现在还没有连上画布。无边画板的连接跟着会话走：插件一运行就是就绪的，面板收着也算 —— '
  + '所以这里多半是页面还没加载完 / 插件没启用 / 刚刷新过。要用 canvas_status 再看一眼，'
  + '或在会话页头点一下「画板」按钮看面板里报什么错（那颗按钮只控制面板显示 / 隐藏）。'

/**
 * 绘制约束：模型在画布上最容易画歪的几条规矩（每条都是一次返工换来的）。
 * 画板自己的 guide() 不归插件改，这些就跟着 canvas_help 的答案和 canvas_call 的
 * 工具描述一起交给模型 —— 工具描述每一轮都在上下文里，比事后看导出图更早。
 */
export const DRAWING_RULES = [
  '层带面板 panel 是「横向层带」：左侧固定 150px 图标 / 标签列，右侧才是内容区。只拿它做横向分层（一层一条）；建完必须用 create({type:"card", panel:"<面板id>", col, row}) 把内容区填满。',
  '没有内容卡片的 panel 是空壳：竖向的「体系 / 支柱 / 保障」（四纵那种）不要用 panel —— 标签列右边会空出一大块。改用 card（layout:"stack" 的竖长卡片：图标在上、标题在下）。四纵要「贯穿」：每纵是**一整张**窄长卡，从最上层顶边一直到最下层底边（本图：82 宽 × 972 高，左 2 列 x 252/354、右 2 列 x 2124/2226，上下与三横齐平，离层带 24、列间 20）；窄到 82 宽时标题会自动竖排（一字一行），图标用 iconPct:5 缩小，sub 留空（窄列里写不下）。别做 240 宽的大柱 —— 四列加起来太宽。',
  '层带里的卡片交给 panel + col + row 自动排（整块垂直居中），别手写 x / y / w —— 但层带顶部另放了描述行 text 时，自动居中会压到描述行：这时卡片 y 用 update 手写（描述行 panel.y+22、第一排卡片 panel.y+74、第二排 panel.y+186、面板高 308）。层带宽度 ≥ 900 才排得下一排 4–5 张卡（1800 宽最舒服）。',
  '层带上下留白要对称：面板顶 → 描述行、描述行 → 最上一排卡片、最下一排卡片 → 面板底边用同一个间距（这张图 22px，卡片行距 12px）；别让卡片下面的空白比顶部大。',
  '层带标签列固定 150px，不会为长标签自动撑开：中文标签按「字数 × 字号 × 1.16 ≤ 150」估宽（5 个字的标签 labelSize 最大 25，26 会在 DOM 预览里折成两行）。超了就降字号或缩短标签。',
  '图标优先用插件内置图标库：先 canvas_icons {q:"solar"} 搜（Energy Icons，2063 个，能源 / 气候 / 数据 / 商务 / 界面都有），拿到的 ref 写进 icon，如 icon:"energy:solar-panel"（加 :bold 用粗体）；插件按 accent（卡片）/ labelColor（面板）给它上色，要别的颜色就在同一份参数里加 iconColor:"#2563eb"。库里没有再退回画板自带的 11 个 key（server / db / …）或 "@icons/x.svg" 文件。',
]

const TOOL_STATUS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    canvasOpen: { type: 'boolean', description: '有没有一块打开的画布可以被驱动。' },
    canvases: {
      type: 'array',
      items: { type: 'object' },
      description: '每块打开的画布：canvasId、sessionId、标题、心跳空闲毫秒。',
    },
    pendingCalls: { type: 'integer', description: '正在等画布回话的调用数。' },
    stats: { type: 'object', description: '累计调用 / 成功 / 失败。' },
    appRoot: { type: 'string', description: '当前读取的无边画板目录。' },
    appRootOk: { type: 'boolean', description: '那个目录里画板资源是否齐全。' },
    detail: { type: 'string', description: '人话版本的状态说明。' },
  },
}

export function clampScale(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 2
  return Math.max(1, Math.min(4, Math.round(n * 100) / 100))
}

/** 画布矩形：四个数都得是有限数、且宽高为正，否则当作没给。 */
export function normalizeRegion(value) {
  if (!value || typeof value !== 'object') return null
  const x = Number(value.x)
  const y = Number(value.y)
  const w = Number(value.w)
  const h = Number(value.h)
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null
  return { x, y, w, h }
}

/** 从 `data:image/png;base64,...` 里取出字节。 */
export function decodePngDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null
  const comma = dataUrl.indexOf(',')
  if (!dataUrl.startsWith('data:') || comma < 0) return null
  const base64 = dataUrl.slice(comma + 1)
  if (!base64) return null
  return Buffer.from(base64, 'base64')
}

/**
 * 「空壳层带」体检：panel 的内容区里一个别的元素都没有。
 * panel 是横向层带（左 150px 标签列 + 右侧内容区）；只拿它当竖排标签，右边就会空一大块。
 * 只在拿到完整元素列表时叫它（state，或没带 type / text 过滤的 canvasElements）。
 */
export function findEmptyPanels(elements) {
  if (!Array.isArray(elements) || !elements.length) return []
  const panels = elements.filter((e) => e && e.type === 'panel')
  if (!panels.length) return []
  const others = elements.filter((e) => e && e.type !== 'panel' && e.type !== 'arrow')
  const inContent = (p, o) => {
    const cx = Number(o.x) + Number(o.w || 0) / 2
    const cy = Number(o.y) + Number(o.h || 0) / 2
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) return false
    const c = p.content
    if (c && Number.isFinite(Number(c.x))) {
      return cx >= c.x && cx <= c.x + c.w && cy >= c.y && cy <= c.y + c.h
    }
    // 没带 content 的摘要就按画板的固定几何算：左 150 标签列 + 两侧 24 内边距
    const x = Number(p.x) + 174
    const w = Number(p.w || 0) - 198
    const y = Number(p.y) + 16
    const h = Number(p.h || 0) - 32
    return cx >= x && cx <= x + w && cy >= y && cy <= y + h
  }
  return panels
    .filter((p) => !others.some((o) => inContent(p, o)))
    .map((p) => ({
      code: 'empty_panel',
      id: p.id,
      message: `层带「${p.label || p.text || p.id}」的内容区是空的 —— panel 只做横向层带：`
        + `请用 create({type:"card", panel:"${p.id}", col, row}) 放内容卡片；`
        + '如果它只是个竖向标签 / 支柱，请改成 card(layout:"stack") 或 text。',
    }))
}

const ICON_FILE_REF = /^(?:@|file:)\s*(.+)$/

/** "@icons/a.svg" / "file:icons/a.svg" → 文件路径；普通的 icon 值（key / data URL）返回 null。 */
export function iconFileRef(value) {
  if (typeof value !== 'string') return null
  const m = ICON_FILE_REF.exec(value.trim())
  return m ? m[1].trim() : null
}

const ENERGY_REF = /^energy:\s*(.+)$/i
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/i
const HEX_COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/**
 * "energy:solar-panel" / "energy:solar-panel:bold" → { slug, variant }；
 * 不是内置图标库的引用返回 null（那就走 @文件 / 内置 key 的老路）。
 */
export function parseEnergyRef(value) {
  if (typeof value !== 'string') return null
  const m = ENERGY_REF.exec(value.trim())
  if (!m) return null
  let body = m[1].trim()
  let variant = 'regular'
  if (body.endsWith(':bold')) {
    variant = 'bold'
    body = body.slice(0, -5).trim()
  }
  if (!SLUG_RE.test(body)) return null
  return { slug: body, variant }
}

/**
 * 内置图标库的图标是单色矢量（currentColor）——插件在解析时按元素配色给它上色：
 * 卡片用 accent（我们图里图标跟强调色走），面板用 labelColor；还给了 iconColor 就用它。
 * `style: {...}` 那种包装写法也认。
 */
export function iconTintColor(value) {
  if (!value || typeof value !== 'object') return '#7ea6ff'
  const style = value.style && typeof value.style === 'object' ? value.style : {}
  const look = (key) => {
    const v = typeof value[key] === 'string' ? value[key] : (typeof style[key] === 'string' ? style[key] : null)
    return v && HEX_COLOR.test(v.trim()) ? v.trim() : null
  }
  const order = value.type === 'panel'
    ? ['iconColor', 'labelColor', 'accent', 'color', 'titleColor']
    : ['iconColor', 'accent', 'titleColor', 'color', 'labelColor']
  for (const key of order) {
    const v = look(key)
    if (v) return v
  }
  return '#7ea6ff'
}

/**
 * 把 args 里的图标引用解析成画板认的 data URL（返回替换后的新 args，其余字段原样）：
 *   - icon: "energy:<slug>" / "energy:<slug>:bold" → 内置图标库（resolveEnergy 注入），按 iconTintColor 上色；
 *   - icon: "@icons/x.svg" / "file:…" → readIcon 读盘内联；
 *   - 其余（画板内置 key / data URL / http）原样。
 * 图标库路径同一层的 iconColor 会被消费掉（不发给画板）。`run` 的 ops 里嵌套的也认。
 */
export async function resolveIconRefs(value, { readIcon = null, resolveEnergy = null } = {}) {
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) out.push(await resolveIconRefs(item, { readIcon, resolveEnergy }))
    return out
  }
  if (!value || typeof value !== 'object') return value

  const usesEnergy = typeof value.icon === 'string'
    && parseEnergyRef(value.icon) !== null
    && typeof resolveEnergy === 'function'
  const tint = usesEnergy ? iconTintColor(value) : null
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (key === 'iconColor' && usesEnergy) continue
    if (key === 'icon' && typeof item === 'string') {
      if (usesEnergy) {
        const url = await resolveEnergy(item, tint)
        if (!url) throw new Error(`图标库里没有这个图标：${item}（先用 canvas_icons {q:"…"} 查一下 slug）`)
        out.icon = url
        continue
      }
      const ref = iconFileRef(item)
      if (ref && typeof readIcon === 'function') {
        try {
          out.icon = await readIcon(ref)
        } catch (error) {
          throw new Error(`图标文件读不到：${ref}（${String(error?.message ?? error)}）`)
        }
        continue
      }
      out.icon = item
      continue
    }
    out[key] = await resolveIconRefs(item, { readIcon, resolveEnergy })
  }
  return out
}

const LABEL_COL_W = 150
const LABEL_TRACKING = 1.16 // DOM 里 .label 有 letter-spacing:.16em；画布导出不吃这一口

/**
 * 「标签要折行」体检：面板标签列写死 150px（画板常量，不会为长标签自动撑开）。
 * DOM 预览按 字数 × 字号 × 1.16 估宽，超过 150 就折成两行 —— 导出 canvas 反而常常是
 * 单行（它不加字距），于是出现「预览折了、导出好好的」那种不一致。
 */
export function findWrappedLabels(elements) {
  if (!Array.isArray(elements)) return []
  const out = []
  for (const e of elements) {
    if (!e || e.type !== 'panel') continue
    const label = String(e.label || e.text || '')
    if (!label || label.includes('\n')) continue
    const size = Number(e.style?.labelSize ?? e.labelSize ?? 15)
    if (!Number.isFinite(size) || size <= 0) continue
    const width = [...label].length * size * LABEL_TRACKING
    if (width > LABEL_COL_W) {
      const fit = Math.max(8, Math.floor(LABEL_COL_W / ([...label].length * LABEL_TRACKING)))
      out.push({
        code: 'label_wrap',
        id: e.id,
        message: `层带「${label}」的标签估宽 ${Math.round(width)}px > 150px 的标签列，DOM 预览会折行：`
          + `把 labelSize 降到 ≤ ${fit}，或把标签缩短。`,
      })
    }
  }
  return out
}

/** 给 canvas_call 的结果补上插件层的提示（不改画板返回的已有字段）。 */
function decorateResult(tool, args, result) {
  if (!result || typeof result !== 'object' || result.ok === false) return result
  const out = { ...result }
  if (tool === 'create' && args && args.type === 'panel' && out.id) {
    out.next = `层带面板已建（${out.id}）。内容区要马上用 create({type:"card", panel:"${out.id}", col:0, row:0}) 放卡片；`
      + '没有内容的竖向「体系」请改用 card(layout:"stack") 或 text（见 canvas_help 的 drawing_rules）。'
  }
  if (tool === 'state' || (tool === 'canvasElements' && !args?.type && !args?.text)) {
    const warnings = [...findEmptyPanels(out.elements), ...findWrappedLabels(out.elements)]
    if (warnings.length) out.drawing_warnings = warnings
  }
  return out
}

/**
 * @param {{
 *   service: object,
 *   config: object,
 *   savePng?: (bytes: Buffer, options: object) => Promise<{path: string}>,
 *   readHelp?: () => Promise<string | null>,
 *   readIcon?: (ref: string, exec?: object) => Promise<string>,
 *   iconLibrary?: { info: () => Promise<object>, search: (options: object) => Promise<object>, resolve: (ref: string, color: string) => Promise<string | null> },
 * }} input
 */
export function buildToolDefinitions({ service, config, savePng = null, readHelp = null, readIcon = null, iconLibrary = null }) {
  /** 每次调用都问一遍桥：用户随时会关掉面板，缓存「有没有画布」只会骗自己。 */
  const ensureCanvas = () => {
    const status = service.status()
    if (!status.canvasOpen) {
      const error = new Error(NO_CANVAS_HINT)
      error.code = 'no_canvas'
      throw error
    }
    return status
  }

  const callCanvas = async (tool, args, signal) => {
    ensureCanvas()
    signal?.throwIfAborted?.()
    return await service.call({ tool, args })
  }

  /**
   * 导出区域：给了 `region` 就用它；给了 `canvas`（名字或 id）就问画板要那块画布的矩形。
   * 为什么值得多这一步：画板导出时**先铺一层自己的暗底**，只有导出区域正好等于某块画布
   * 才会把该画布的 `bgColor` 盖上去（画板按 ±0.5px 容差认画布：拖过的画布可能是 171.6 这种
   * 小数，而这里拿到的 canvasElements 矩形是取整的 172）。所以整板导出永远是暗底 —— 一块
   * 浅色画布导出来会变成深色底配深色标题字，看着像没改。
   */
  const resolveRegion = async (args, exec) => {
    const explicit = normalizeRegion(args?.region)
    if (explicit) return explicit
    const name = typeof args?.canvas === 'string' ? args.canvas.trim() : ''
    if (!name) return null
    const found = await callCanvas('canvasElements', { canvas: name, arrows: false }, exec?.signal)
    if (found?.ok === false) {
      const error = new Error(found.error?.message ?? `没找到画布 ${name}`)
      error.code = found.error?.code ?? 'bad_canvas'
      throw error
    }
    return normalizeRegion(found?.canvas)
  }

  return [
    {
      name: 'canvas_status',
      description:
        'Report whether a Boundless canvas is connected in the Web GUI (it is ready as soon as the plugin runs '
        + 'in a session — the canvas sheet being hidden does not matter), which Sessions hold one, '
        + 'and whether the plugin found the drawing app on disk. Read-only; call it before driving the canvas '
        + 'when you are unsure the plugin is loaded in this session.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: TOOL_STATUS, render: renderJson },
      timeoutMs: 15_000,
      execute: async () => {
        const status = service.status()
        return {
          canvasOpen: status.canvasOpen,
          canvases: status.canvases,
          pendingCalls: status.pending,
          stats: status.stats,
          appRoot: status.appRoot,
          appRootOk: status.appRootOk,
          detail: status.canvasOpen
            ? `有 ${status.canvases.length} 块打开的画布，可以直接画`
            : NO_CANVAS_HINT,
        }
      },
    },

    {
      name: 'canvas_help',
      description:
        'Return the Boundless canvas reference: without arguments the full list of canvas actions and their arguments; '
        + 'with a type, the complete field table for that element type (panel, card, text, image, arrow, canvas) '
        + 'including ranges, enums, and defaults. Use it instead of guessing field names for canvas_call. '
        + 'It works whether or not a canvas is open: with one, the canvas itself answers; without one, '
        + 'the drawing app\'s own API document on disk answers. '
        + 'Every answer also carries `drawing_rules` — the plugin\'s drawing constraints (read them before '
        + 'laying out a diagram: a panel is a horizontal layer band that must be filled with cards, '
        + 'never a vertical pillar; a 150px label column does not auto-expand; icons come from the built-in '
        + 'Energy Icons library via canvas_icons / icon:"energy:<slug>").',
      parameters: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            description: 'Element type whose field table you want: panel, card, text, image, arrow, or canvas. Omit for the action list.',
          },
        },
        additionalProperties: false,
      },
      output: { schema: OBJECT_OUTPUT, render: renderJson },
      timeoutMs: 30_000,
      execute: async (args) => {
        const type = typeof args?.type === 'string' ? args.type.trim() : ''
        /** 每条 canvas_help 的答案都带上绘制约束；有图标库时再报一句它的规模与用法。 */
        const withExtras = async (value) => {
          const out = value && typeof value === 'object'
            ? { ...value, drawing_rules: DRAWING_RULES }
            : { value, drawing_rules: DRAWING_RULES }
          if (iconLibrary) {
            try {
              const info = await iconLibrary.info()
              out.icon_library = {
                name: info.name,
                license: info.license,
                count: info.count,
                tool: 'canvas_icons',
                usage: 'icon: "energy:<slug>"（加 :bold 用粗体）；先 canvas_icons {q:"…"} 搜',
              }
            } catch { /* 图标库读不到不该连带 help 一起挂 */ }
          }
          return out
        }
        // 有画布就问画布（那是权威，还可能带它自己的扩展）；没有就读盘上的接口文档，
        // 于是「先查字段再动手」这件事在画布打开之前就能做。
        if (service.status().canvasOpen) {
          const value = await service.call({ tool: 'help', args: type ? { type } : {} })
          return await withExtras(value)
        }
        const markdown = typeof readHelp === 'function' ? await readHelp() : null
        if (typeof markdown !== 'string' || !markdown.trim()) {
          return await withExtras({
            canvasOpen: false,
            source: 'none',
            detail: `${NO_CANVAS_HINT}（另外没读到画板的 docs/agent-api.md，字段表暂时给不出来。）`,
          })
        }
        return await withExtras({
          canvasOpen: false,
          source: 'docs/agent-api.md',
          detail: '画布还没连上，以下是画板自带的接口文档（动作、参数、字段表都在里面）；'
            + '连上画布后再调用本工具，答案由画布本身给出。',
          markdown,
        })
      },
    },

    {
      name: 'canvas_icons',
      description:
        'Search the plugin\'s built-in Energy Icons library (2063 icons, MIT: energy, climate, industry, data, '
        + 'business, interface pictograms). Prefer these icons over hand-drawn SVG or generic clip-art. '
        + 'Every match returns a `ref` like "energy:solar-panel": pass it as the `icon` of canvas_call '
        + 'create/update (or inside run ops) and the plugin inlines the SVG as a data URL, tinted with the '
        + 'element\'s accent (cards) or labelColor (panels) — add iconColor:"#2563eb" to the same args to choose '
        + 'another colour, or append ":bold" to the ref for the bold weight. Call with no arguments to list the '
        + 'categories. Works with or without an open canvas.',
      parameters: {
        type: 'object',
        properties: {
          q: { type: 'string', description: 'Keyword(s), English or Chinese: solar / 太阳能, tree / 树, fire / 防火, shield, database, 充电桩 … Each match carries name (English) and zh (Chinese).' },
          category: { type: 'string', description: 'Restrict to one category id (call with no arguments for the category list).' },
          limit: { type: 'number', description: 'Max matches to return, 1–30; default 12.' },
        },
        additionalProperties: false,
      },
      output: { schema: OBJECT_OUTPUT, render: renderJson },
      timeoutMs: 15_000,
      execute: async (args) => {
        if (!iconLibrary) throw new Error('这个 profile 没有加载内置图标库（assets/energy-icons.json 缺失）')
        const q = typeof args?.q === 'string' ? args.q.trim() : ''
        const category = typeof args?.category === 'string' ? args.category.trim() : ''
        if (!q && !category) {
          const info = await iconLibrary.info()
          return {
            ok: true,
            library: { name: info.name, license: info.license, count: info.count },
            categories: info.categories,
            hint: '用 q 搜关键词（中英文都行：solar / 太阳能 / tree / 树 / 防火 …），把返回的 ref 写进 canvas_call 的 icon，'
              + '例如 create({type:"card", title:"光伏阵列", icon:"energy:solar-panel"})；加 :bold 用粗体。',
          }
        }
        const result = await iconLibrary.search({ q, category, limit: args?.limit })
        return {
          ok: true,
          library: 'Energy Icons',
          query: q || undefined,
          category: category || undefined,
          total: result.total,
          matches: result.matches,
          hint: result.total
            ? '这些 ref 直接写进 create/update 的 icon（run 里的 ops 也认）；加 :bold 用粗体，iconColor 可指定颜色。'
            : '没有匹配。换个关键词试试（中英文都行，例如 solar / 太阳能 / 电池 …），或先 canvas_icons {} 看分类。',
        }
      },
    },

    {
      name: 'canvas_call',
      description:
        'Run one Boundless canvas action against the canvas the user has open in the Web GUI. '
        + 'Actions create, position, style, connect, and inspect elements and canvases (create, update, remove, connect, '
        + 'topology, layout, align, distribute, canvasCreate, canvasElements, find, select, view, svg, mermaid, state, '
        + 'undo, redo, clear, run, exportJSON, importJSON). Call canvas_help first when you need an action\'s arguments '
        + 'or an element type\'s field names. Every call lands in the canvas undo history and is saved with the project; '
        + 'a failure returns ok:false with a code and message rather than throwing. '
        + 'Drawing constraints: a `panel` is a HORIZONTAL layer band (150px label column + content area) — '
        + 'fill it through create({type:"card", panel, col, row}); never use a panel as a vertical pillar or '
        + 'label (its right side stays empty) — use a card with layout:"stack" or a text element instead. '
        + 'A panel label column is a fixed 150px and does not auto-expand: keep Chinese labels ≤ 4 chars at 26px, '
        + 'or drop labelSize (5 chars need labelSize ≤ 24) — otherwise the DOM preview wraps. '
        + 'For icons prefer the built-in library: canvas_icons → icon:"energy:<slug>" (or a drawing-app key, '
        + 'or "@path/to/icon.svg" which the plugin inlines as a data URL).',
      parameters: {
        type: 'object',
        properties: {
          tool: { type: 'string', description: 'Action name, for example create, connect, topology, canvasElements, state.' },
          args: { type: 'object', description: 'That action\'s arguments, for example { type: "card", title: "网关" }.' },
        },
        required: ['tool'],
        additionalProperties: false,
      },
      output: { schema: OBJECT_OUTPUT, render: renderJson },
      timeoutMs: 90_000,
      execute: async (args, exec) => {
        const tool = typeof args?.tool === 'string' ? args.tool.trim() : ''
        if (!tool) throw new Error('canvas_call 需要参数 tool（动作名）；用 canvas_help 取动作清单')
        if (tool === 'call') throw new Error('canvas_call 不接受 tool:"call"')
        let callArgs = args?.args ?? {}
        if (callArgs && typeof callArgs === 'object') {
          callArgs = await resolveIconRefs(callArgs, {
            readIcon: typeof readIcon === 'function' ? (ref) => readIcon(ref, exec) : null,
            resolveEnergy: iconLibrary ? (ref, color) => iconLibrary.resolve(ref, color) : null,
          })
        }
        const result = await callCanvas(tool, callArgs, exec?.signal)
        return decorateResult(tool, callArgs, result)
      },
    },

    {
      name: 'canvas_export',
      description:
        'Export the open canvas as a PNG file and return its path. Write the path to show or keep the image; '
        + 'read the file with read_image when you need to look at it. This does not change the canvas.',
      parameters: {
        type: 'object',
        properties: {
          scale: { type: 'number', description: 'Pixel scale, 1 to 4; default 2.' },
          name: { type: 'string', description: 'File name without extension; default includes a timestamp.' },
          canvas: {
            type: 'string',
            description:
              'Canvas name or id to export on its own. Use canvas_call {tool:"canvasElements"} to see the names. '
              + 'Worth naming whenever a canvas has its own background colour: the app only paints that colour '
              + 'when the export region is exactly one canvas, so a whole-board export always comes out on the '
              + 'app\'s own dark background.',
          },
          region: {
            type: 'object',
            description: 'Explicit region {x,y,w,h} in canvas pixels, in place of canvas.',
          },
        },
        additionalProperties: false,
      },
      output: {
        // Harness 的工具输出 schema 只支持 JSON Schema 的一个受限子集：
        // 属性上的 `required` 会被判成不支持的写法（会直接导致插件加载失败），
        // 所以这里只声明是个对象，字段由 render 给人看。
        schema: OBJECT_OUTPUT,
        render: (_args, value) => [{ type: 'text', text: `已导出 ${value.path}（${value.bytes} 字节）` }],
      },
      timeoutMs: 120_000,
      execute: async (args, exec) => {
        if (typeof savePng !== 'function') throw new Error('这个 profile 里没有可用的导出目录，canvas_export 不可用')
        ensureCanvas()
        const scale = clampScale(args?.scale)
        const region = await resolveRegion(args, exec)
        const result = await callCanvas('exportPNG', region ? { scale, region } : { scale }, exec?.signal)
        if (result?.ok === false) {
          const error = new Error(result.error?.message ?? '画布导出失败')
          error.code = result.error?.code ?? 'export_failed'
          throw error
        }
        const bytes = decodePngDataUrl(result?.dataURL)
        if (bytes === null) throw new Error('画布没有返回 PNG 数据')
        const saved = await savePng(bytes, { name: args?.name, exec })
        return { path: saved.path, bytes: bytes.byteLength, scale, region }
      },
    },

    {
      name: 'canvas_open',
      description:
        'Explain how to get the Boundless canvas panel on screen. The panel is a show/hide sheet opened by the user '
        + 'from the session header — the canvas is already connected while it is hidden. This tool reports whether '
        + 'a canvas is ready instead of opening the panel, because the click is the user\'s.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: OBJECT_OUTPUT, render: renderJson },
      timeoutMs: 15_000,
      execute: async () => {
        const status = service.status()
        return {
          open: status.canvasOpen,
          canvases: status.canvases,
          hint: status.canvasOpen
            ? '画布已经就绪，可以直接用 canvas_call 画（面板只是显示 / 隐藏；要看画板就点会话页头的「画板」按钮）。'
            : NO_CANVAS_HINT,
        }
      },
    },
  ]
}

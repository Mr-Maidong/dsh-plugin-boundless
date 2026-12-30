/**
 * 插件内置图标库：Energy Icons（MIT，© 2026 Sam Passmore / ItsSam）。
 *
 * 数据在 assets/energy-icons.json（scripts/build-energy-icons.py 从用户给的
 * energy-icons.zip 打出来）：2063 个图标 × 48px regular / bold 两套矢量，
 * 外加名称、分类、关键词。第一次用到时才读盘，6.8MB JSON 只解析一次。
 *
 * 模型看到的入口是 canvas_icons 工具 + canvas_call 里的 icon: "energy:<slug>"：
 * 这里只做「查」和「取」——不碰画板，也不改画板自己那 11 个内置图标。
 */
import { readFile } from 'node:fs/promises'
import { parseEnergyRef } from './tools.js'

/** 「树」这类中文查询映射到的英文检索词 —— 图标库的关键词全是英文。 */
const ZH_ALIASES = [
  ['森林', 'forest tree'], ['树', 'tree'], ['林', 'forest tree'], ['叶', 'leaf'], ['苗', 'sprout'], ['草', 'grass'],
  ['防火', 'wildfire fire'], ['火', 'fire flame wildfire'], ['虫', 'bug ladybird'], ['鸟', 'bird'], ['动物', 'paw bird'],
  ['安全', 'shield security'], ['盾', 'shield'], ['锁', 'lock'], ['法规', 'scales gavel'], ['法', 'scales gavel law'],
  ['合规', 'shield-check certificate'], ['审批', 'stamp signature'], ['证书', 'certificate'], ['签名', 'signature'],
  ['文档', 'file clipboard'], ['清单', 'clipboard list'], ['标准', 'clipboard-check list-checks'], ['检查', 'check'],
  ['数据库', 'database'], ['数据', 'database data'], ['云', 'cloud'], ['服务器', 'server'], ['网络', 'network wifi'],
  ['卫星', 'satellite'], ['无人机', 'drone'], ['定位', 'map-pin navigation'], ['地图', 'map'], ['芯片', 'cpu chip'],
  ['齿轮', 'gear'], ['工具', 'wrench gear'], ['维护', 'wrench'], ['回收', 'recycle'], ['电', 'bolt electricity'],
  ['太阳能', 'solar'], ['光伏', 'solar'], ['风', 'wind'], ['建筑', 'building'], ['用户', 'user'], ['图片', 'image'], ['图层', 'layers'],
  ['分享', 'share'], ['共享', 'share'], ['报警', 'siren alarm'], ['警报', 'siren alarm'], ['监控', 'monitor radar'],
]

const CYRILLIC_OR_CJK = /[\u4e00-\u9fff]/
const ICON_COLOR_RE = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const DEFAULT_TINT = '#7ea6ff'

/**
 * 12 个分类的中文名。svg 包自己的分类标签是英文（Generation / Grid & Storage …），
 * 中文界面的素材库和 canvas_icons 的返回里都显示这一列。没收录的分类退回英文 label。
 */
export const CATEGORY_ZH = {
  generation: '发电',
  'grid-storage': '电网储能',
  'heat-buildings': '供热建筑',
  fuels: '燃料',
  climate: '气候',
  transport: '交通',
  industry: '工业',
  data: '数据',
  business: '商业',
  tools: '工具',
  'home-travel': '居家出行',
  interface: '界面',
}

/**
 * 把用户写的一句查询拆成「词 → 候选词」的数组：空格分开的每个词都要命中；
 * 中文词用别名表扩成一组英文候选（命中任意一个即可，比如「防火」→ wildfire / fire / flame）。
 */
export function expandIconQuery(q) {
  const raw = String(q || '').toLowerCase().split(/[\s,，、;；/|]+/).map((s) => s.trim()).filter(Boolean)
  const groups = []
  for (const token of raw) {
    if (CYRILLIC_OR_CJK.test(token)) {
      const alts = new Set()
      for (const [zh, en] of ZH_ALIASES) if (token.includes(zh)) for (const w of en.split(' ')) alts.add(w)
      // 每个图标都带中文名（assets/energy-icons-zh.json），中文词本身也是一个候选：
      // 别名表管「防火 → wildfire」这种同义词，中文名管「太阳能板 → 太阳能板」
      // 「充电桩 → 充电桩」这种直搜。没收录的中文词原样搜，不吞掉。
      alts.add(token)
      groups.push([...alts])
    } else {
      groups.push([token])
    }
  }
  return groups
}

function termScore(icon, t) {
  const slug = icon.slug.toLowerCase()
  const name = icon.name.toLowerCase()
  const kw = (icon.keywords || []).join(' ').toLowerCase()
  const cat = icon.category.toLowerCase()
  const zh = typeof icon.zh === 'string' ? icon.zh.toLowerCase() : ''
  // 中文名命中排在英文命中前面：搜「充电桩」时「充电桩」本身（300）不能被
  // 别名表里「电 → bolt」扩出来的闪电图标（≤100）挤到后面。
  if (zh && CYRILLIC_OR_CJK.test(t)) {
    if (zh === t) return 300
    if (zh.startsWith(t)) return 260
    if (zh.includes(t)) return 200
  }
  if (slug === t) return 100
  if (slug.split('-').includes(t)) return 60
  if (slug.includes(t)) return 40
  if (name.includes(t)) return 30
  if (kw.includes(t)) return 20
  if (cat.includes(t)) return 8
  return 0
}

function scoreIcon(icon, groups) {
  let score = 0
  for (const alts of groups) {
    let best = 0
    for (const t of alts) best = Math.max(best, termScore(icon, t))
    if (!best) return 0
    score += best
  }
  return score
}

function viewIcon(icon) {
  return {
    ref: `energy:${icon.slug}`,
    name: icon.name,
    zh: icon.zh || '',
    category: icon.category,
    keywords: (icon.keywords || []).slice(0, 8).join(', '),
  }
}

/**
 * 在已经建好的索引上过滤：返回**完整**图标对象（带 svg），不做条数截断。
 * 素材库（画板左侧第二栏）要把整屏格子都画出来，所以不能再走 searchIconIndex 的 30 条上限。
 */
export function filterIconIndex(index, { q = '', category = '' } = {}) {
  const cat = String(category || '').trim().toLowerCase()
  const groups = expandIconQuery(q)
  const pool = index.icons.filter((icon) => !cat || icon.category === cat)
  if (!groups.length) {
    return pool
  }
  return pool
    .map((icon) => ({ icon, score: scoreIcon(icon, groups) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.icon.slug.length - b.icon.slug.length || a.icon.slug.localeCompare(b.icon.slug))
    .map((row) => row.icon)
}

/** 在已经建好的索引上搜（给模型看的精简视图）。返回 { total, matches }。 */
export function searchIconIndex(index, { q = '', category = '', limit = 12 } = {}) {
  const cap = Math.max(1, Math.min(30, Number(limit) || 12))
  const list = filterIconIndex(index, { q, category })
  return { total: list.length, matches: list.slice(0, cap).map(viewIcon) }
}

/** 把 icon: "energy:<slug>"（可带 :bold）解析成按 color 着色的 data URL；不认识就返回 null。 */
export function resolveEnergyIcon(index, ref, color) {
  const parsed = parseEnergyRef(ref)
  if (!parsed) return null
  const icon = index.bySlug?.get(parsed.slug)
  if (!icon) return null
  const svg = parsed.variant === 'bold' ? (icon.bold || icon.svg) : icon.svg
  if (typeof svg !== 'string' || !svg) return null
  const tint = typeof color === 'string' && ICON_COLOR_RE.test(color.trim()) ? color.trim() : DEFAULT_TINT
  const colored = svg.split('currentColor').join(tint)
  return `data:image/svg+xml;base64,${Buffer.from(colored, 'utf8').toString('base64')}`
}

/** 建索引：给每个分类补上数量，bySlug 方便取图。 */
export function buildIconIndex(pack) {
  const bySlug = new Map((pack.icons || []).map((icon) => [icon.slug, icon]))
  const counts = new Map()
  for (const icon of pack.icons || []) counts.set(icon.category, (counts.get(icon.category) || 0) + 1)
  const categories = (pack.categories || []).map((c) => ({
    id: c.id,
    label: c.label,
    zh: CATEGORY_ZH[c.id] || c.label,
    count: counts.get(c.id) || 0,
  }))
  return { ...pack, bySlug, categories }
}

/**
 * 图标库句柄（Host 用）。第一次调用才读盘；失败会把缓存清掉，下次还能重试。
 * @param {string|URL} packPath assets/energy-icons.json 的路径
 */
export function createIconLibrary(packPath) {
  let loaded = null
  const load = () => {
    if (!loaded) {
      loaded = readFile(packPath, 'utf8')
        .then((raw) => buildIconIndex(JSON.parse(raw)))
        .catch((error) => {
          loaded = null
          throw error
        })
    }
    return loaded
  }
  return {
    async info() {
      const index = await load()
      return {
        name: index.name,
        license: index.license,
        count: index.icons.length,
        categories: index.categories,
      }
    },
    async search(options) {
      return searchIconIndex(await load(), options)
    },
    async resolve(ref, color) {
      return resolveEnergyIcon(await load(), ref, color)
    },
  }
}

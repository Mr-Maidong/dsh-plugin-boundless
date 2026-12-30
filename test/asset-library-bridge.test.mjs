/**
 * 素材库（原「组件库」）的桥：不改画板源码，靠注入的 frame-bridge.js 接管 #compBody。
 *
 * 这里给桥一份很小的 DOM / fetch / archboard 替身，把「点开 tab → 拉 /plugins/boundless/icons
 * → 分类 chips + 分组网格 → 搜索（含画板自己把 #compBody 冲回默认三组的那一下）
 * → 点格子换图标 / 在画布中心放新卡片 → 拖到落点」整条路真跑一遍。
 * 图标数据用 4 个假素材（2 类），够验结构、不拖慢测试；真数据在 icon-library / api 的测试里验。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = await readFile(path.join(root, 'src', 'client', 'frame-bridge.js'), 'utf8')
const ORIGIN = 'http://127.0.0.1:63269'

// 只跑 bootAssetLibrary：其它 whenBody 的启动项（图层默认隐藏 / 选区观察 / ⌘ 标签 /
// 晚到的顶栏）各有人在别的测试里验，这里把它们摘掉，免得给替身塞整套画板。
const TEST_SOURCE = SOURCE
  .replace('  whenBody(bootLayers)\n', '')
  .replace('  whenBody(bootSelection)\n', '')
  .replace('  whenBody(relabelAll)\n', '')
  .replace('  whenBody(bootAssetLibrary)\n', '  bootAssetLibrary()\n')
  .replace('  whenBody(function () { watchLateInit(Date.now() + 10_000) })\n', '')

const svg = (label) => '<svg width="48" height="48" viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg">'
  + '<path d="M0 0h48v48H0z" fill="currentColor"/><title>' + label + '</title></svg>'

const PACK = {
  categories: [
    { id: 'generation', label: 'Generation', zh: '发电', count: 2 },
    { id: 'climate', label: 'Climate', zh: '气候', count: 2 },
  ],
  icons: [
    { slug: 'solar-panel', name: 'Solar panel', zh: '太阳能板', category: 'generation', keywords: ['solar'], svg: svg('solar') },
    { slug: 'wind-turbine', name: 'Wind turbine', zh: '风力发电机', category: 'generation', keywords: ['wind'], svg: svg('wind') },
    { slug: 'tree', name: 'Tree', zh: '树', category: 'climate', keywords: ['tree'], svg: svg('tree') },
    { slug: 'wildfire', name: 'Wildfire', zh: '野火', category: 'climate', keywords: ['fire'], svg: svg('fire') },
  ],
}

/** 和 Host 的 /icons 一样按 q（英文 + 中文名 + 一个中文别名表）和 category 过滤。 */
function payloadFor(url) {
  const u = new URL(url, ORIGIN)
  const q = (u.searchParams.get('q') || '').trim().toLowerCase()
  const cat = u.searchParams.get('category') || ''
  let list = PACK.icons.filter((icon) => !cat || icon.category === cat)
  if (q) {
    const alias = { 防火: 'fire' }[q] || q
    list = list.filter((icon) => (icon.slug + ' ' + icon.name + ' ' + icon.zh + ' ' + icon.keywords.join(' ')).toLowerCase().includes(alias))
  }
  return { name: 'Energy Icons', license: 'MIT', total: PACK.icons.length, count: list.length, categories: PACK.categories, icons: list }
}

function makeHarness() {
  const docListeners = {}
  const timers = new Map()
  let nextTimer = 1
  const fetches = []
  const calls = []
  const selection = { ids: [] }

  const host = {
    _html: '',
    get innerHTML() { return this._html },
    set innerHTML(value) { this._html = String(value) },
    get childElementCount() { return this._html ? 1 : 0 },
  }
  const countEl = { textContent: '' }
  const ghost = { style: {}, textContent: '' }
  const viewport = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 660, right: 1000, bottom: 660 }),
    contains: () => true,
  }
  const stage = {}
  const search = {
    id: 'lpSearch', nodeType: 1, value: '', childNodes: [], attrs: { placeholder: '搜索图层 / 组件', 'aria-label': '搜索图层 / 组件' },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null },
    setAttribute(name, value) { this.attrs[name] = String(value) },
  }
  const tabText = { nodeType: 3, nodeValue: '\n          组件库\n        ' }
  const tab = {
    nodeType: 1, childNodes: [tabText], attrs: {},
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null },
    setAttribute(name, value) { this.attrs[name] = String(value) },
    closest(sel) { return sel === '.lp-tab[data-lptab="comp"]' ? this : null },
  }
  const sec = { nodeType: 1, childNodes: [{ nodeType: 3, nodeValue: '组件库' }], getAttribute: () => null, setAttribute() {} }

  const nodes = { compBody: host, compCount: countEl, lpSearch: search, cpGhost: ghost, viewport, stage }
  const document = {
    getElementById: (id) => nodes[id] || null,
    querySelector: (sel) => (sel === '#lpPaneComp .lp-sec-t' ? sec : null),
    querySelectorAll: (sel) => (sel === '.lp-tab[data-lptab="comp"]' ? [tab] : []),
    addEventListener(type, fn, capture) {
      ;(docListeners[type] = docListeners[type] || []).push({ fn, capture: !!capture })
    },
  }

  const win = {
    location: { origin: ORIGIN, href: `${ORIGIN}/plugins/boundless/app/index.html` },
    parent: { postMessage() {} },
    addEventListener() {},
    removeEventListener() {},
    setTimeout(fn) { const id = nextTimer++; timers.set(id, fn); return id },
    clearTimeout(id) { timers.delete(id) },
    fetch(url) {
      fetches.push(String(url))
      return Promise.resolve({ ok: true, status: 200, json: async () => payloadFor(url) })
    },
    btoa: globalThis.btoa,
    getComputedStyle: () => ({ transform: 'matrix(2, 0, 0, 2, 100, 50)' }),
    DOMMatrix: class DOMMatrix {
      constructor(text) {
        const m = /matrix\(([^)]+)\)/.exec(String(text))
        const p = m ? m[1].split(',').map(Number) : [1, 0, 0, 1, 0, 0]
        this.a = p[0]; this.b = p[1]; this.c = p[2]; this.d = p[3]; this.e = p[4]; this.f = p[5]
      }
    },
  }

  // 画布上两条卡片 + 一条面板 + 一条文字：卡片 / 面板的 accent 不同，文字不该被改。
  const elements = [
    { id: 'c1', type: 'card', style: { accent: '#7ea6ff' } },
    { id: 'p1', type: 'panel', style: { accent: '#63c9a4' } },
    { id: 't1', type: 'text', style: {} },
  ]
  win.archboard = {
    call(tool, args) {
      calls.push([tool, args])
      if (tool === 'state') return { ok: true, elements: elements.map((e) => ({ ...e, style: { ...e.style } })), selection: selection.ids.slice() }
      if (tool === 'create') return { ok: true, id: 'new1' }
      return { ok: true }
    },
  }

  const context = vm.createContext({
    window: win, document, Date, Object, String, JSON, console, encodeURIComponent, decodeURIComponent, unescape,
  })
  vm.runInContext(TEST_SOURCE, context)

  function fire(type, event) {
    const list = docListeners[type] || []
    const ordered = [...list.filter((l) => l.capture), ...list.filter((l) => !l.capture)]
    for (const l of ordered) l.fn(event)
  }
  const fakeTarget = (selector, attrs) => {
    const node = { getAttribute: (name) => attrs[name] ?? null }
    node.closest = (sel) => (sel === selector ? node : null)
    return node
  }
  async function settle() {
    for (let i = 0; i < 20; i++) await Promise.resolve()
  }
  function flushTimers() {
    const fns = [...timers.values()]
    timers.clear()
    for (const fn of fns) fn()
  }

  return {
    document, win, host, countEl, ghost, viewport, search, tabText, tab, sec, fetches, calls, selection,
    fire, settle, flushTimers,
    tile: (slug) => fakeTarget('.bl-libTile', { 'data-bl-slug': slug }),
    chip: (cat) => fakeTarget('.bl-libCat', { 'data-bl-cat': cat }),
  }
}

test('素材库：桥一启动就改名、占住 #compBody，不让画板自己的「基础组件 / 素材 / 模板」画出来', () => {
  assert.notEqual(TEST_SOURCE, SOURCE, 'bootAssetLibrary 的启动行没接上')
  const h = makeHarness()
  assert.ok(h.tabText.nodeValue.includes('素材库'))
  assert.ok(!h.tabText.nodeValue.includes('组件库'))
  assert.equal(h.sec.childNodes[0].nodeValue, '素材库')
  assert.equal(h.search.getAttribute('placeholder'), '搜索图层 / 素材')
  assert.equal(h.search.getAttribute('aria-label'), '搜索图层 / 素材')
  assert.match(h.host.innerHTML, /正在载入素材/)
  assert.equal(h.host.childElementCount, 1)
  assert.equal(h.fetches.length, 0, '没点开素材库之前不该先拉数据')
})

test('素材库：点开 tab 才拉 /plugins/boundless/icons，按分类分组渲染，chip 是「全部 + 12 类」', async () => {
  const h = makeHarness()
  h.fire('click', { target: h.tab })
  assert.equal(h.fetches.length, 1)
  assert.equal(h.fetches[0], '/plugins/boundless/icons?q=&category=')
  await h.settle()

  const html = h.host.innerHTML
  assert.equal((html.match(/class="bl-libTile"/g) || []).length, 4)
  assert.ok(html.includes('data-bl-sec="generation"'))
  assert.ok(html.includes('data-bl-sec="climate"'))
  assert.ok(html.includes('data-bl-slug="solar-panel"'))
  assert.ok(html.includes('<span class="bl-libName">太阳能板</span>'), '格子底下显示中文名')
  assert.ok(html.includes('>发电<'))
  assert.ok(html.includes('>气候<'))
  assert.equal((html.match(/data-bl-cat=/g) || []).length, 3, '全部 + 两个分类')
  assert.match(html, /class="bl-libCat on"[^>]*data-bl-cat=""/)
  assert.equal(h.countEl.textContent, '4 项')
  // 缩略图是 mask（currentColor 换成黑、颜色交给 CSS），落到画布的才是按 accent 上色的整段 svg。
  assert.match(html, /--bl-ico:url\(data:image\/svg\+xml;base64,/)
  assert.ok(html.includes('title="太阳能板 · Solar panel · 发电"'), '悬停 title 里中英文都有')
  assert.equal(h.calls.length, 0, '只是看素材，不该动画布')
})

test('素材库：分类 chip 走 category 过滤；搜索走同一个 #lpSearch；画板把 #compBody 冲掉后还能画回来', async () => {
  const h = makeHarness()
  h.fire('click', { target: h.tab })
  await h.settle()

  h.fire('click', { target: h.chip('climate') })
  assert.match(h.fetches.at(-1), /category=climate/)
  await h.settle()
  assert.ok(h.host.innerHTML.includes('data-bl-sec="climate"'))
  assert.ok(!h.host.innerHTML.includes('data-bl-sec="generation"'))
  assert.equal(h.countEl.textContent, '2 项')
  assert.match(h.host.innerHTML, /class="bl-libCat on"[^>]*data-bl-cat="climate"/)

  // 画板自己的 #lpSearch input 监听会把 #compBody 冲回默认三组（基础组件 / 素材 / 模板）。
  h.host.innerHTML = '<div class="cp-grp">画板默认的组件库</div>'
  h.search.value = 'solar'
  h.fire('input', { target: h.search })
  assert.ok(h.host.innerHTML.includes('bl-lib'), 'input 当场就要把素材库画回来，别闪回默认三组')
  assert.equal(h.fetches.at(-1), '/plugins/boundless/icons?q=&category=climate', '防抖还没到，不该立刻发请求')

  h.flushTimers()
  assert.equal(h.fetches.at(-1), '/plugins/boundless/icons?q=solar&category=', '一打字就搜全库（分类自己让开）')
  await h.settle()
  assert.ok(h.host.innerHTML.includes('data-bl-sec="search"'))
  assert.ok(h.host.innerHTML.includes('data-bl-slug="solar-panel"'))
  assert.ok(!h.host.innerHTML.includes('data-bl-slug="tree"'))
  assert.equal(h.countEl.textContent, '1 项')

  // 中文别名照样能搜（和 canvas_icons 同一套索引）。
  h.search.value = '防火'
  h.fire('input', { target: h.search })
  h.flushTimers()
  await h.settle()
  assert.ok(h.host.innerHTML.includes('data-bl-slug="wildfire"'))

  // 中文名直搜：搜「太阳能」就能命中，不用记英文关键字。
  h.search.value = '太阳能'
  h.fire('input', { target: h.search })
  h.flushTimers()
  await h.settle()
  assert.ok(h.host.innerHTML.includes('data-bl-slug="solar-panel"'))
  assert.ok(!h.host.innerHTML.includes('data-bl-slug="wind-turbine"'))

  // 清空搜索 → 回到全部分类分组。
  h.search.value = ''
  h.fire('input', { target: h.search })
  h.flushTimers()
  await h.settle()
  assert.equal((h.host.innerHTML.match(/class="bl-libTile"/g) || []).length, 4)

  // 搜不到：一条「没有找到」而不是空白（也不留一个 0 条的搜索结果组）。
  h.search.value = 'zzzz-no-such'
  h.fire('input', { target: h.search })
  h.flushTimers()
  await h.settle()
  assert.equal((h.host.innerHTML.match(/class="bl-libTile"/g) || []).length, 0)
  assert.ok(h.host.innerHTML.includes('bl-libEmpty'))
  assert.ok(!h.host.innerHTML.includes('data-bl-sec="search"'))
  assert.equal(h.countEl.textContent, '0 项')
})

test('素材库：点了格子——有选中卡片 / 面板就按各自 accent 换图标；没选中就在画布中心放一张新卡片', async () => {
  const h = makeHarness()
  h.fire('click', { target: h.tab })
  await h.settle()
  h.calls.length = 0

  h.selection.ids = []
  h.fire('click', { target: h.tile('tree') })
  const created = h.calls.find((c) => c[0] === 'create')
  assert.ok(created, '没选中时应该 create 一张卡片')
  assert.equal(created[1].type, 'card')
  assert.equal(created[1].title, '树')
  assert.match(created[1].icon, /^data:image\/svg\+xml;base64,/)
  // 视口 1000×660 的中心 (500,330)，stage matrix(2,0,0,2,100,50) → 世界 (200,140) → 卡片左上 (200-195, 140-46)。
  assert.equal(created[1].x, 5)
  assert.equal(created[1].y, 94)
  assert.ok(Buffer.from(created[1].icon.split(',')[1], 'base64').toString('utf8').includes('#7ea6ff'))
  assert.equal(h.calls.filter((c) => c[0] === 'update').length, 0)

  // 选中两张卡片 / 面板（accent 不同）→ 各按自己的颜色换图标，不新建。
  h.calls.length = 0
  h.selection.ids = ['c1', 'p1']
  h.fire('click', { target: h.tile('solar-panel') })
  const updates = h.calls.filter((c) => c[0] === 'update')
  assert.equal(updates.length, 2)
  const byColor = {}
  for (const [, args] of updates) {
    const color = Buffer.from(args.patch.icon.split(',')[1], 'base64').toString('utf8').includes('#63c9a4') ? 'p1' : 'c1'
    byColor[color] = [...args.ids]
  }
  assert.deepEqual(byColor.c1, ['c1'])
  assert.deepEqual(byColor.p1, ['p1'])
  assert.equal(h.calls.filter((c) => c[0] === 'create').length, 0)

  // 选中的是文字（不能换图标）→ 当没选中处理，在画布中心放新卡片。
  h.calls.length = 0
  h.selection.ids = ['t1']
  h.fire('click', { target: h.tile('wildfire') })
  assert.equal(h.calls.filter((c) => c[0] === 'update').length, 0)
  assert.equal(h.calls.filter((c) => c[0] === 'create').length, 1)
})

test('素材库：Enter / 空格在格子上等于点它，而且拦在画板全局键盘监听前面（不会变成按住平移）', async () => {
  const h = makeHarness()
  h.fire('click', { target: h.tab })
  await h.settle()
  h.calls.length = 0
  h.selection.ids = ['c1']

  let prevented = false
  let stopped = false
  h.fire('keydown', {
    key: ' ', target: h.tile('tree'),
    preventDefault() { prevented = true }, stopPropagation() { stopped = true },
  })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  const updates = h.calls.filter((c) => c[0] === 'update')
  assert.equal(updates.length, 1)
  assert.deepEqual([...updates[0][1].ids], ['c1'])

  // 不在格子 / chip / 重试按钮上的空格不归素材库管。
  let preventedOther = false
  h.fire('keydown', { key: ' ', target: { closest: () => null }, preventDefault() { preventedOther = true } })
  assert.equal(preventedOther, false)
})

test('素材库：把格子拖到画布——ghost 跟着走，松手在落点放一张带图标的卡片', async () => {
  const h = makeHarness()
  h.fire('click', { target: h.tab })
  await h.settle()
  h.calls.length = 0
  h.selection.ids = []

  const target = h.tile('wind-turbine')
  const dataTransfer = { setData() {}, effectAllowed: '' }
  h.fire('dragstart', { target, dataTransfer })
  assert.equal(h.ghost.style.display, 'block')
  assert.equal(h.ghost.textContent, '风力发电机')

  h.fire('dragover', { target: h.viewport, clientX: 300, clientY: 210, dataTransfer: {}, preventDefault() {} })
  assert.equal(h.ghost.style.left, '312px')
  assert.equal(h.ghost.style.top, '222px')

  h.fire('drop', { target: h.viewport, clientX: 300, clientY: 210, preventDefault() {}, dataTransfer: {} })
  h.fire('dragend', { target, dataTransfer })

  const created = h.calls.find((c) => c[0] === 'create')
  assert.ok(created)
  assert.equal(created[1].title, '风力发电机')
  assert.match(created[1].icon, /^data:image\/svg\+xml;base64,/)
  // 落点 (300,210) → 世界 ((300-100)/2, (210-50)/2) = (100,80) → 卡片左上 (100-195, 80-46)。
  assert.equal(created[1].x, -95)
  assert.equal(created[1].y, 34)
  assert.equal(h.ghost.style.display, 'none')
})

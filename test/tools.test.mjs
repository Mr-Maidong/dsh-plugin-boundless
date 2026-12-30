/**
 * 工具定义：形状（schema）、失败路径、透传参数。
 *
 * 只测「不依赖画布」的部分 + 用假 service 测透传 —— 真正的像素级效果在浏览器里验。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildToolDefinitions,
  clampScale,
  decodePngDataUrl,
  DRAWING_RULES,
  findEmptyPanels,
  findWrappedLabels,
  iconFileRef,
  iconTintColor,
  NO_CANVAS_HINT,
  normalizeRegion,
  parseEnergyRef,
  toPlainJson,
} from '../src/tools.js'

/** 一个记录调用的假 service。 */
function fakeService({ open = true, reply } = {}) {
  const calls = []
  return {
    calls,
    status() {
      return {
        canvasOpen: open,
        canvases: open ? [{ canvasId: 'c1', sessionId: 's1', title: null, idleMs: 12 }] : [],
        pending: 0,
        stats: { calls: 0, done: 0, failed: 0 },
        appRoot: '/tmp/archboard',
        appRootOk: true,
        detail: 'ok',
      }
    },
    async call(input) {
      calls.push(input)
      if (typeof reply === 'function') return await reply(input)
      return { ok: true, echoed: input }
    },
  }
}

const config = { appRoot: '/tmp/archboard', exportDir: '.boundless', callTimeoutMs: 1000, documents: [] }

function byName(defs, name) {
  const found = defs.find((d) => d.name === name)
  assert.ok(found, `缺少工具 ${name}`)
  return found
}

test('定义：六个工具，名字与描述齐备', () => {
  const defs = buildToolDefinitions({ service: fakeService(), config })
  assert.deepEqual(defs.map((d) => d.name), [
    'canvas_status', 'canvas_help', 'canvas_icons', 'canvas_call', 'canvas_export', 'canvas_open',
  ])
  for (const def of defs) {
    assert.ok(def.description.length > 20, `${def.name} 描述太短`)
    assert.equal(def.parameters.type, 'object')
    assert.ok(def.output?.schema, `${def.name} 缺 output.schema`)
    assert.equal(typeof def.execute, 'function')
  }
})

/**
 * Harness 的工具 schema 只支持 JSON Schema 的受限子集，属性上的 `required`
 * 会直接把插件挡在激活之外（实测报 JsonSchemaError）。输入参数用
 * `required: []` 数组，输出 schema 一律不写 —— 这条测试守住它。
 */
test('定义：schema 不出现 DSH 不支持的写法', () => {
  const defs = buildToolDefinitions({ service: fakeService(), config })
  const walk = (node, trail) => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${trail}[${index}]`))
      return
    }
    if (!node || typeof node !== 'object') return
    if (trail.endsWith('properties') || trail.includes('properties.')) {
      for (const banned of ['required', 'minimum', 'maximum', 'format', 'pattern']) {
        assert.equal(node[banned], undefined, `${trail} 上不该有 ${banned}`)
      }
    }
    for (const [key, value] of Object.entries(node)) walk(value, `${trail}.${key}`)
  }
  for (const def of defs) {
    walk(def.parameters, `${def.name}.parameters`)
    walk(def.output.schema, `${def.name}.output.schema`)
    // 参数上的 required 必须是数组（DSH 的写法），不能是布尔。
    if (def.parameters.required !== undefined) {
      assert.ok(Array.isArray(def.parameters.required), `${def.name} 的 required 必须是数组`)
    }
  }
})

test('canvas_status：没有画布时给解法，而不是报错', async () => {
  const def = byName(buildToolDefinitions({ service: fakeService({ open: false }), config }), 'canvas_status')
  const value = await def.execute({}, {})
  assert.equal(value.canvasOpen, false)
  assert.equal(value.detail, NO_CANVAS_HINT)
  assert.match(value.detail, /画板/)
})

test('canvas_call：没有画布时不派活', async () => {
  const service = fakeService({ open: false })
  const def = byName(buildToolDefinitions({ service, config }), 'canvas_call')
  await assert.rejects(() => def.execute({ tool: 'state' }, {}), (error) => {
    assert.equal(error.code, 'no_canvas')
    return true
  })
  assert.equal(service.calls.length, 0)
})

test('canvas_call：动作名与参数原样透传', async () => {
  const service = fakeService()
  const def = byName(buildToolDefinitions({ service, config }), 'canvas_call')
  const args = { type: 'card', title: '网关', style: { accent: '#7ea6ff' } }
  await def.execute({ tool: 'create', args }, {})
  assert.deepEqual(service.calls, [{ tool: 'create', args }])
})

test('canvas_call：缺 tool / 递归 call 被挡下', async () => {
  const def = byName(buildToolDefinitions({ service: fakeService(), config }), 'canvas_call')
  await assert.rejects(() => def.execute({}, {}), /需要参数 tool/)
  await assert.rejects(() => def.execute({ tool: 'call' }, {}), /不接受/)
  await assert.rejects(() => def.execute({ tool: '   ' }, {}), /需要参数 tool/)
})

test('canvas_help：不带 type 走动作清单，带 type 透传', async () => {
  const service = fakeService()
  const def = byName(buildToolDefinitions({ service, config }), 'canvas_help')
  await def.execute({}, {})
  await def.execute({ type: 'card' }, {})
  assert.deepEqual(service.calls, [{ tool: 'help', args: {} }, { tool: 'help', args: { type: 'card' } }])
})

/**
 * 查字段不该被「用户还没点开面板」挡住：没有画布时回落到磁盘上的接口文档。
 */
test('canvas_help：没有画布时回落读盘，且不去打扰画布', async () => {
  const service = fakeService({ open: false })
  const def = byName(buildToolDefinitions({
    service,
    config,
    readHelp: async () => '# 控制台接口\n\n| 工具 | 作用 |\n',
  }), 'canvas_help')

  const value = await def.execute({ type: 'card' }, {})
  assert.equal(value.canvasOpen, false)
  assert.equal(value.source, 'docs/agent-api.md')
  assert.match(value.markdown, /控制台接口/)
  assert.equal(service.calls.length, 0, '没有画布就不该往画布上发调用')
})

test('canvas_help：连文档也读不到时，给出可执行的说明而不是抛错', async () => {
  const def = byName(buildToolDefinitions({
    service: fakeService({ open: false }),
    config,
    readHelp: async () => null,
  }), 'canvas_help')

  const value = await def.execute({}, {})
  assert.equal(value.source, 'none')
  assert.match(value.detail, /画板/)
})

test('canvas_export：默认 scale=2，落到注入的 savePng', async () => {
  const service = fakeService({
    reply: () => ({ ok: true, dataURL: 'data:image/png;base64,aGVsbG8=' }),
  })
  const saved = []
  const def = byName(buildToolDefinitions({
    service,
    config,
    savePng: async (bytes, options) => {
      saved.push({ bytes: bytes.toString('utf8'), options })
      return { path: '/work/.boundless/out.png' }
    },
  }), 'canvas_export')

  const value = await def.execute({}, {})
  assert.equal(value.path, '/work/.boundless/out.png')
  assert.equal(value.scale, 2)
  assert.equal(value.bytes, 5)
  assert.deepEqual(service.calls, [{ tool: 'exportPNG', args: { scale: 2 } }])
  assert.equal(saved[0].bytes, 'hello')
})

test('canvas_export：给画布名字时按那块画布的矩形导出（否则画板只铺自己的暗底）', async () => {
  const service = fakeService({
    reply: (input) => (input.tool === 'canvasElements'
      ? { ok: true, canvas: { id: 'c9', name: '下单支付时序', x: 1720, y: 0, w: 1600, h: 900 }, elements: [] }
      : { ok: true, dataURL: 'data:image/png;base64,aGVsbG8=' }),
  })
  const def = byName(buildToolDefinitions({
    service, config, savePng: async () => ({ path: '/work/.boundless/seq.png' }),
  }), 'canvas_export')

  const value = await def.execute({ canvas: '下单支付时序', scale: 2 }, {})
  assert.deepEqual(service.calls, [
    { tool: 'canvasElements', args: { canvas: '下单支付时序', arrows: false } },
    { tool: 'exportPNG', args: { scale: 2, region: { x: 1720, y: 0, w: 1600, h: 900 } } },
  ], '要先问画布矩形，再拿它当导出区域')
  assert.deepEqual(value.region, { x: 1720, y: 0, w: 1600, h: 900 })
})

test('canvas_export：显式 region 直接透传，不去打扰画布', async () => {
  const service = fakeService({ reply: () => ({ ok: true, dataURL: 'data:image/png;base64,aGVsbG8=' }) })
  const def = byName(buildToolDefinitions({
    service, config, savePng: async () => ({ path: '/x.png' }),
  }), 'canvas_export')

  await def.execute({ region: { x: 1, y: 2, w: 3, h: 4 } }, {})
  assert.deepEqual(service.calls, [{ tool: 'exportPNG', args: { scale: 2, region: { x: 1, y: 2, w: 3, h: 4 } } }])

  // 小数画布（拖过的画布：x=171.6、w=2207.92）不能取整，否则画板的底色就对不上。
  await def.execute({ region: { x: 171.6, y: -351, w: 2207.92, h: 1280 } }, {})
  assert.deepEqual(service.calls.at(-1).args.region, { x: 171.6, y: -351, w: 2207.92, h: 1280 })
})

test('canvas_export：region 写坏了就当没给（宁可整板导出，也不要导出一块空区域）', async () => {
  const service = fakeService({ reply: () => ({ ok: true, dataURL: 'data:image/png;base64,aGVsbG8=' }) })
  const def = byName(buildToolDefinitions({
    service, config, savePng: async () => ({ path: '/x.png' }),
  }), 'canvas_export')

  await def.execute({ region: { x: 0, y: 0, w: 0, h: 'nope' } }, {})
  assert.deepEqual(service.calls, [{ tool: 'exportPNG', args: { scale: 2 } }])
})

test('canvas_export：画布名字对不上时把画板给的提示带出来，而不是导出一张空图', async () => {
  const service = fakeService({
    reply: (input) => (input.tool === 'canvasElements'
      ? { ok: false, error: { code: 'bad_canvas', message: '没有匹配到画布: 时序图' } }
      : { ok: true, dataURL: 'data:image/png;base64,aGVsbG8=' }),
  })
  const def = byName(buildToolDefinitions({
    service, config, savePng: async () => ({ path: '/x.png' }),
  }), 'canvas_export')

  await assert.rejects(() => def.execute({ canvas: '时序图' }, {}), (error) => {
    assert.equal(error.code, 'bad_canvas')
    assert.equal(error.message, '没有匹配到画布: 时序图')
    return true
  })
  assert.equal(service.calls.length, 1, '名字对不上就不该再去导出')
})

test('canvas_export：没有导出目录时明确不可用', async () => {
  const def = byName(buildToolDefinitions({ service: fakeService(), config }), 'canvas_export')
  await assert.rejects(() => def.execute({}, {}), /没有可用的导出目录/)
})

test('canvas_export：画布自己报错时把原因带出来', async () => {
  const service = fakeService({ reply: () => ({ ok: false, error: { code: 'bad_args', message: '画布是空的' } }) })
  const def = byName(buildToolDefinitions({
    service, config, savePng: async () => ({ path: '/x.png' }),
  }), 'canvas_export')
  await assert.rejects(() => def.execute({}, {}), (error) => {
    assert.equal(error.code, 'bad_args')
    assert.equal(error.message, '画布是空的')
    return true
  })
})

test('canvas_open：只报状态，不替用户点按钮', async () => {
  const def = byName(buildToolDefinitions({ service: fakeService({ open: false }), config }), 'canvas_open')
  const value = await def.execute({}, {})
  assert.equal(value.open, false)
  assert.match(value.hint, /画板/)
})

test('normalizeRegion：只收四个有限数、宽高为正的矩形', () => {
  assert.deepEqual(normalizeRegion({ x: 1, y: 2, w: 3, h: 4 }), { x: 1, y: 2, w: 3, h: 4 })
  assert.deepEqual(normalizeRegion({ x: '5', y: 0, w: '3', h: 4 }), { x: 5, y: 0, w: 3, h: 4 })
  const frac = { x: 171.6, y: -351, w: 2207.92, h: 1280 }
  assert.deepEqual(normalizeRegion(frac), frac, '小数边界原样留着，别取整')
  assert.equal(normalizeRegion({ x: 0, y: 0, w: 0, h: 10 }), null, '宽为 0 不是一块画布')
  assert.equal(normalizeRegion({ x: 'a', y: 0, w: 3, h: 4 }), null)
  assert.equal(normalizeRegion(null), null)
})

test('clampScale：夹在 1..4，坏值回 2', () => {
  assert.equal(clampScale(undefined), 2)
  assert.equal(clampScale(0), 2)
  assert.equal(clampScale(-3), 2)
  assert.equal(clampScale('abc'), 2)
  assert.equal(clampScale(0.5), 1)
  assert.equal(clampScale(9), 4)
  assert.equal(clampScale(3.5), 3.5)
})

test('decodePngDataUrl：只认 data: 前缀', () => {
  assert.equal(decodePngDataUrl('data:image/png;base64,aGk=').toString('utf8'), 'hi')
  assert.equal(decodePngDataUrl('http://x/y.png'), null)
  assert.equal(decodePngDataUrl('data:image/png;base64,'), null)
  assert.equal(decodePngDataUrl(undefined), null)
})

test('toPlainJson：把 Host 校验会拒绝的值挡在外面', () => {
  assert.deepEqual(toPlainJson({ a: undefined, b: () => 1, c: NaN, d: Infinity, e: [1, undefined] }), {
    c: null, d: null, e: [1, null],
  })
  assert.equal(toPlainJson(new Date('2026-01-02T03:04:05Z')), '2026-01-02T03:04:05.000Z')
  assert.equal(toPlainJson(10n), '10')
  assert.equal(toPlainJson(undefined), null)
})

/* ------------------------------------------------------------------ 绘制约束 */

test('canvas_help：答案带 drawing_rules（有画布 / 读盘回落两条路都带）', async () => {
  const open = byName(buildToolDefinitions({ service: fakeService(), config }), 'canvas_help')
  const viaCanvas = await open.execute({}, {})
  assert.deepEqual(viaCanvas.drawing_rules, DRAWING_RULES)
  assert.ok(DRAWING_RULES.some((rule) => /panel/.test(rule) && /层带/.test(rule)))
  assert.ok(DRAWING_RULES.some((rule) => /layout:"stack"/.test(rule)), '要写明竖向的体系该用什么')

  const closed = byName(buildToolDefinitions({
    service: fakeService({ open: false }),
    config,
    readHelp: async () => '# 控制台接口\n',
  }), 'canvas_help')
  const viaDisk = await closed.execute({}, {})
  assert.deepEqual(viaDisk.drawing_rules, DRAWING_RULES)
})

test('canvas_call 的描述里直接写着层带约束（工具描述每一轮都在上下文里）', () => {
  const def = byName(buildToolDefinitions({ service: fakeService(), config }), 'canvas_call')
  assert.match(def.description, /HORIZONTAL layer band/)
  assert.match(def.description, /layout:"stack"/)
  assert.match(def.description, /@path\/to\/icon\.svg/)
})

test('canvas_call：刚建完层带面板就提醒用卡片填内容区', async () => {
  const service = fakeService({ reply: (input) => (input.tool === 'create' ? { ok: true, id: 'p42' } : { ok: true }) })
  const def = byName(buildToolDefinitions({ service, config }), 'canvas_call')
  const panel = await def.execute({ tool: 'create', args: { type: 'panel', label: '业务应用层' } }, {})
  assert.match(panel.next, /p42/)
  assert.match(panel.next, /layout:"stack"/)
  const card = await def.execute({ tool: 'create', args: { type: 'card', title: '林长制管理' } }, {})
  assert.equal(card.next, undefined, '卡片不用跟着念')
})

test('findEmptyPanels：内容区没有别的元素的层带才报；放了卡片就不算', () => {
  const pillar = {
    id: 'p1', type: 'panel', text: '政策法规体系', x: 180, y: -130, w: 240, h: 757,
    content: { x: 354, y: -114, w: 80, h: 725 },
  }
  const band = {
    id: 'p2', type: 'panel', text: '业务应用层', x: 460, y: -130, w: 1640, h: 520,
    content: { x: 634, y: -114, w: 1442, h: 488 },
  }
  const card = { id: 'c1', type: 'card', x: 634, y: 24, w: 272, h: 100 }
  assert.deepEqual(findEmptyPanels([]), [])
  const only = findEmptyPanels([pillar])
  assert.equal(only.length, 1)
  assert.equal(only[0].code, 'empty_panel')
  assert.match(only[0].message, /政策法规体系/)
  assert.match(only[0].message, /panel:"p1"/)
  assert.deepEqual(findEmptyPanels([band, card]), [])
})

test('canvas_call：state / canvasElements 结果里报空壳层带；带 type 过滤的查询不误报', async () => {
  const pillar = {
    id: 'p1', type: 'panel', text: '政策法规体系', x: 180, y: -130, w: 240, h: 757,
    content: { x: 354, y: -114, w: 80, h: 725 },
  }
  const service = fakeService({ reply: () => ({ ok: true, elements: [pillar] }) })
  const def = byName(buildToolDefinitions({ service, config }), 'canvas_call')

  const st = await def.execute({ tool: 'state' }, {})
  assert.equal(st.drawing_warnings.length, 1)
  assert.equal(st.drawing_warnings[0].code, 'empty_panel')

  const all = await def.execute({ tool: 'canvasElements', args: { canvas: '主画布' } }, {})
  assert.equal(all.drawing_warnings.length, 1)

  const onlyPanels = await def.execute({ tool: 'canvasElements', args: { canvas: '主画布', type: 'panel' } }, {})
  assert.equal(onlyPanels.drawing_warnings, undefined, '只查了 panel 时看不到别的元素，别误报')
})

test('iconFileRef：只认 @ / file: 前缀的 icon 引用', () => {
  assert.equal(iconFileRef('@icons/a.svg'), 'icons/a.svg')
  assert.equal(iconFileRef('file: icons/b.svg'), 'icons/b.svg')
  assert.equal(iconFileRef('db'), null)
  assert.equal(iconFileRef('data:image/svg+xml;base64,AAA'), null)
  assert.equal(iconFileRef(undefined), null)
})

test('canvas_call：icon 写 "@路径" / "file:" 时由插件读文件内联成 data URL（create / run 都认）', async () => {
  const seen = []
  const readIcon = async (ref) => {
    seen.push(ref)
    const mime = ref.endsWith('.png') ? 'image/png' : 'image/svg+xml'
    return `data:${mime};base64,${Buffer.from(`<${ref}/>`).toString('base64')}`
  }
  const service = fakeService({ reply: () => ({ ok: true }) })
  const def = byName(buildToolDefinitions({ service, config, readIcon }), 'canvas_call')

  await def.execute({ tool: 'create', args: { type: 'card', icon: '@icons/tree.svg', title: '古树' } }, {})
  assert.deepEqual(seen, ['icons/tree.svg'])
  assert.match(service.calls[0].args.icon, /^data:image\/svg\+xml;base64,/)
  assert.equal(service.calls[0].args.title, '古树', '别的字段原样')

  await def.execute({
    tool: 'run',
    args: {
      ops: [
        { tool: 'create', args: { type: 'card', icon: 'file:icons/bird.svg' } },
        { tool: 'update', args: { ids: ['c1'], patch: { icon: '@icons/badge.png' } } },
      ],
    },
  }, {})
  assert.deepEqual(seen.slice(1), ['icons/bird.svg', 'icons/badge.png'])
  assert.match(service.calls[1].args.ops[0].args.icon, /^data:image\/svg\+xml;base64,/)
  assert.match(service.calls[1].args.ops[1].args.patch.icon, /^data:image\/png;base64,/)

  await def.execute({ tool: 'create', args: { type: 'card', icon: 'db' } }, {})
  assert.equal(service.calls[2].args.icon, 'db', '内置 key 不碰')
})

test('canvas_call：图标文件读不到时明确报错，不把 "@路径" 原样发给画布', async () => {
  const service = fakeService()
  const def = byName(buildToolDefinitions({
    service,
    config,
    readIcon: async () => { throw new Error('ENOENT: no such file') },
  }), 'canvas_call')

  await assert.rejects(
    () => def.execute({ tool: 'create', args: { type: 'card', icon: '@icons/nope.svg' } }, {}),
    (error) => {
      assert.match(error.message, /图标文件读不到：icons\/nope\.svg/)
      return true
    },
  )
  assert.equal(service.calls.length, 0, '读不到就别去画布上试')
})

/* ------------------------------------------------------------------ 内置图标库 */

function fakeIconLibrary() {
  const lib = {
    seen: [],
    async info() {
      return { name: 'Energy Icons', license: 'MIT', count: 2063, categories: [{ id: 'generation', label: 'Generation', count: 194 }] }
    },
    async search(options) {
      lib.seen.push(options)
      return { total: 1, matches: [{ ref: 'energy:solar-panel', name: 'Solar panel', category: 'generation', keywords: 'solar, PV' }] }
    },
    async resolve(ref, color) {
      lib.seen.push({ ref, color })
      if (ref.includes('nope')) return null
      return `data:image/svg+xml;base64,${Buffer.from(`${ref}|${color}`).toString('base64')}`
    },
  }
  return lib
}

test('parseEnergyRef：认 energy:<slug>（可带 :bold），别的 icon 写法原样放过', () => {
  assert.deepEqual(parseEnergyRef('energy:solar-panel'), { slug: 'solar-panel', variant: 'regular' })
  assert.deepEqual(parseEnergyRef('energy:tree:bold'), { slug: 'tree', variant: 'bold' })
  assert.equal(parseEnergyRef('db'), null)
  assert.equal(parseEnergyRef('@icons/tree.svg'), null)
  assert.equal(parseEnergyRef('energy:'), null)
  assert.equal(parseEnergyRef('energy:has space'), null)
})

test('iconTintColor：卡片跟 accent、面板跟 labelColor、iconColor 优先', () => {
  assert.equal(iconTintColor({ type: 'card', accent: '#2563eb', titleColor: '#0f172a' }), '#2563eb')
  assert.equal(iconTintColor({ type: 'panel', accent: '#2563eb', labelColor: '#1d4ed8' }), '#1d4ed8')
  assert.equal(iconTintColor({ type: 'card', accent: '#2563eb', iconColor: '#10b981' }), '#10b981')
  assert.equal(iconTintColor({ type: 'card', style: { accent: '#0d9488' } }), '#0d9488')
})

test('canvas_icons：没参数给分类与规模，有 q 走 search 并带回 ref', async () => {
  const lib = fakeIconLibrary()
  const def = byName(buildToolDefinitions({ service: fakeService(), config, iconLibrary: lib }), 'canvas_icons')

  const cats = await def.execute({}, {})
  assert.equal(cats.library.count, 2063)
  assert.deepEqual(cats.categories, [{ id: 'generation', label: 'Generation', count: 194 }])

  const found = await def.execute({ q: 'solar', limit: 5 }, {})
  assert.deepEqual(lib.seen, [{ q: 'solar', category: '', limit: 5 }])
  assert.equal(found.matches[0].ref, 'energy:solar-panel')
  assert.equal(found.total, 1)

  const bare = buildToolDefinitions({ service: fakeService(), config })
  await assert.rejects(() => byName(bare, 'canvas_icons').execute({ q: 'tree' }, {}), /没有加载内置图标库/)
})

test('canvas_call：icon:"energy:<slug>" 按元素配色内联成 data URL；iconColor 被插件消费掉', async () => {
  const lib = fakeIconLibrary()
  const service = fakeService({ reply: () => ({ ok: true }) })
  const def = byName(buildToolDefinitions({ service, config, iconLibrary: lib }), 'canvas_call')

  await def.execute({ tool: 'create', args: { type: 'card', title: '光伏', accent: '#2563eb', icon: 'energy:solar-panel' } }, {})
  let url = service.calls[0].args.icon
  assert.match(url, /^data:image\/svg\+xml;base64,/)
  assert.equal(Buffer.from(url.split(',')[1], 'base64').toString('utf8'), 'energy:solar-panel|#2563eb')

  await def.execute({ tool: 'create', args: { type: 'panel', label: '层', labelColor: '#1d4ed8', accent: '#2563eb', icon: 'energy:database' } }, {})
  url = service.calls[1].args.icon
  assert.equal(Buffer.from(url.split(',')[1], 'base64').toString('utf8'), 'energy:database|#1d4ed8')

  await def.execute({ tool: 'create', args: { type: 'card', accent: '#2563eb', icon: 'energy:tree:bold', iconColor: '#16a34a' } }, {})
  url = service.calls[2].args.icon
  assert.equal(Buffer.from(url.split(',')[1], 'base64').toString('utf8'), 'energy:tree:bold|#16a34a')
  assert.equal(service.calls[2].args.iconColor, undefined, 'iconColor 不该发给画板')
})

test('canvas_call：图标库没有的 slug 明确报错，不去打扰画布', async () => {
  const lib = fakeIconLibrary()
  const service = fakeService()
  const def = byName(buildToolDefinitions({ service, config, iconLibrary: lib }), 'canvas_call')
  await assert.rejects(
    () => def.execute({ tool: 'create', args: { type: 'card', icon: 'energy:nope' } }, {}),
    /图标库里没有这个图标：energy:nope/,
  )
  assert.equal(service.calls.length, 0)
})

test('findWrappedLabels：150px 标签列放不下 5 字×26px，降到 24 就不报', () => {
  const el = (size) => ({ id: 'p1', type: 'panel', text: '业务应用层', style: { labelSize: size } })
  assert.equal(findWrappedLabels([el(24)]).length, 0)
  const warns = findWrappedLabels([el(26)])
  assert.equal(warns.length, 1)
  assert.equal(warns[0].code, 'label_wrap')
  assert.match(warns[0].message, /labelSize 降到 ≤ 25/)
  assert.equal(findWrappedLabels([{ id: 'c1', type: 'card', text: '业务应用层' }]).length, 0)
})

test('canvas_call：canvasElements 里 26px 的层带标签会报 label_wrap', async () => {
  const panel = {
    id: 'p1', type: 'panel', text: '业务应用层', x: 0, y: 0, w: 1640, h: 360, style: { labelSize: 26 },
    content: { x: 174, y: 16, w: 1442, h: 328 },
  }
  const card = { id: 'c1', type: 'card', x: 634, y: 50, w: 200, h: 100 }
  const service = fakeService({ reply: () => ({ ok: true, elements: [panel, card] }) })
  const def = byName(buildToolDefinitions({ service, config }), 'canvas_call')
  const res = await def.execute({ tool: 'canvasElements' }, {})
  assert.equal(res.drawing_warnings.length, 1)
  assert.equal(res.drawing_warnings[0].code, 'label_wrap')
})

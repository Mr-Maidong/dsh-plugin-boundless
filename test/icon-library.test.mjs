/**
 * 内置图标库（Energy Icons）：从 assets/energy-icons.json 真读一遍，
 * 验规模、检索（英文 / 中文别名）、按色内联。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  buildIconIndex,
  CATEGORY_ZH,
  createIconLibrary,
  expandIconQuery,
  filterIconIndex,
} from '../src/icon-library.js'

const library = createIconLibrary(new URL('../assets/energy-icons.json', import.meta.url))
const index = buildIconIndex(JSON.parse(await readFile(new URL('../assets/energy-icons.json', import.meta.url), 'utf8')))

test('内置图标库：Energy Icons，2063 个，分类计数加起来对得上', async () => {
  const info = await library.info()
  assert.equal(info.name, 'Energy Icons')
  assert.equal(info.license, 'MIT')
  assert.equal(info.count, 2063)
  assert.ok(info.categories.some((c) => c.id === 'generation' && c.count > 0))
  assert.equal(info.categories.reduce((n, c) => n + c.count, 0), 2063)
})

test('search：英文关键词能搜到 solar / tree / shield，limit 生效', async () => {
  const solar = await library.search({ q: 'solar', limit: 8 })
  assert.ok(solar.total > 8)
  assert.equal(solar.matches.length, 8)
  assert.ok((await library.search({ q: 'solar', limit: 30 })).matches.some((m) => m.ref === 'energy:solar-panel'))
  assert.ok((await library.search({ q: 'tree' })).matches.some((m) => m.ref === 'energy:tree'))
  assert.ok((await library.search({ q: 'shield check' })).matches.some((m) => m.ref === 'energy:shield-check'))
})

test('search：中文查询走别名表（树 / 防火 / 数据库）', async () => {
  assert.ok(expandIconQuery('树').some((group) => group.includes('tree')))
  assert.ok((await library.search({ q: '树' })).matches.some((m) => m.ref === 'energy:tree'))
  assert.ok((await library.search({ q: '防火' })).matches.some((m) => m.ref === 'energy:wildfire'))
  assert.ok((await library.search({ q: '数据库' })).matches.some((m) => m.ref === 'energy:database'))
})

test('search：category 过滤只回那一类；搜不到时 total 为 0 且不抛错', async () => {
  const res = await library.search({ q: 'tree', category: 'climate', limit: 30 })
  assert.ok(res.total > 0)
  const all = await library.search({ q: 'tree', limit: 30 })
  assert.ok(all.total >= res.total)
  const miss = await library.search({ q: 'zzzz-no-such-icon' })
  assert.equal(miss.total, 0)
  assert.deepEqual(miss.matches, [])
})

test('resolve：energy:tree 按色内联成 data URL；:bold 是另一份；没这个 slug 返回 null', async () => {
  const url = await library.resolve('energy:tree', '#2563eb')
  assert.match(url, /^data:image\/svg\+xml;base64,/)
  const svg = Buffer.from(url.split(',')[1], 'base64').toString('utf8')
  assert.ok(svg.includes('#2563eb'))
  assert.ok(!svg.includes('currentColor'))

  const bold = await library.resolve('energy:tree:bold', '#2563eb')
  assert.notEqual(bold, url)
  assert.equal(await library.resolve('energy:nope-nope-nope', '#2563eb'), null)
  assert.equal(await library.resolve('db', '#2563eb'), null)
})

test('filter：素材库要的是完整结果（不截断），每个都带 svg；中文别名照旧', () => {
  const all = filterIconIndex(index, {})
  assert.equal(all.length, 2063)
  assert.ok(all[0].svg.includes('<svg'))

  const solar = filterIconIndex(index, { q: 'solar' })
  assert.equal(solar.length, 60)
  assert.ok(solar.length > 30, '不能卡在 searchIconIndex 的 30 条上限上')
  assert.ok(solar.every((icon) => icon.slug && icon.svg))

  const fire = filterIconIndex(index, { q: '防火' })
  assert.ok(fire.length > 0)
  assert.ok(fire.some((icon) => icon.slug === 'wildfire'))
})

test('filter：category 只回那一类；q + category 同时生效；搜不到回空数组', () => {
  const climate = filterIconIndex(index, { category: 'climate' })
  assert.equal(climate.length, 269)
  assert.equal(climate.length, index.categories.find((c) => c.id === 'climate').count)
  assert.ok(climate.every((icon) => icon.category === 'climate'))

  const solarGen = filterIconIndex(index, { q: 'solar', category: 'generation' })
  assert.ok(solarGen.length > 0)
  assert.ok(solarGen.every((icon) => icon.category === 'generation'))
  assert.ok(solarGen.length < filterIconIndex(index, { q: 'solar' }).length)

  assert.ok(filterIconIndex(index, { q: 'tree', category: 'climate' }).every((icon) => icon.category === 'climate'))
  assert.deepEqual(filterIconIndex(index, { q: 'zzzz-no-such-icon' }), [])
})

test('分类带中文名：12 个分类全覆盖，和 CATEGORY_ZH 对得上', async () => {
  const info = await library.info()
  assert.equal(Object.keys(CATEGORY_ZH).length, 12)
  for (const c of info.categories) {
    assert.ok(c.zh, `${c.id} 缺中文名`)
    assert.equal(c.zh, CATEGORY_ZH[c.id])
  }
  assert.equal(info.categories.find((c) => c.id === 'generation').zh, '发电')
  assert.equal(info.categories.find((c) => c.id === 'home-travel').zh, '居家出行')
})

test('中文名：2063 个图标一个不缺；按中文名直搜，中文命中排在英文别名命中前面', () => {
  assert.equal(index.icons.filter((icon) => typeof icon.zh === 'string' && icon.zh.length > 0).length, 2063)
  assert.equal(index.bySlug.get('solar-panel').zh, '太阳能板')

  const solar = filterIconIndex(index, { q: '太阳能' })
  assert.ok(solar.some((icon) => icon.slug === 'solar-panel'))
  assert.ok(solar.slice(0, 10).every((icon) => icon.zh.includes('太阳能')), '名字里带「太阳能」的排最前面')
  assert.ok(solar.some((icon) => icon.slug === 'house-solar'), '别名表扩出来的（户用光伏）也还在，别丢召回')

  // 中文直搜压过「电 → bolt」这种旧别名的干扰：排前面的都是真·充电桩。
  const charger = filterIconIndex(index, { q: '充电桩' })
  assert.equal(charger[0].slug, 'ev-charger')
  assert.ok(charger.slice(0, 10).every((icon) => icon.zh.includes('充电桩')))

  // 「光伏」是「太阳能」的同义词，两边搜都能搜到 solar-panel。
  assert.ok(filterIconIndex(index, { q: '光伏' }).some((icon) => icon.slug === 'solar-panel'))

  // 别名表照旧兜底：中文名里没这个词时走英文（防火 → wildfire / fire）。
  assert.ok(filterIconIndex(index, { q: '防火' }).some((icon) => icon.slug === 'wildfire'))

  // 给模型看的 viewIcon 也带上中文名。
  return library.search({ q: '太阳能', limit: 3 }).then((view) => {
    assert.ok(view.matches.length > 0)
    assert.ok(view.matches[0].zh.includes('太阳能'))
    assert.ok(view.matches.every((m) => typeof m.zh === 'string' && m.zh.length > 0))
  })
})

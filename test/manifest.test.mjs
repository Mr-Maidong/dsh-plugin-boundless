/**
 * 清单与补丁：语法、engines、必须声明的资源。
 *
 * 这些错了不会在 `node --test` 里报，而是插件装不进去、或者装进去了图标与文案缺失，
 * 所以在这里用静态检查兜住。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFile(path.join(root, rel), 'utf8')

test('package.json：bundle / client / exports / files 齐备', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.name, 'dsh-plugin-boundless')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'))
  assert.equal(pkg.exports['.'], './index.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./icon'], './icon.svg')
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json')
  // 运行时要读的画板桥文件必须在 files 里，否则打包发布后拿不到。
  assert.ok(pkg.files.some((entry) => entry.startsWith('src/**')))
  assert.ok(pkg.engines.dsh, '缺少 engines.dsh，DSH 无法判定兼容性')
})

test('cordis.patch.yml：只 insert 一行，且名字对得上', async () => {
  const yaml = await read('cordis.patch.yml')
  assert.match(yaml, /- insert:/)
  assert.match(yaml, /id: boundless/)
  assert.match(yaml, /name: dsh-plugin-boundless/)
  assert.match(yaml, /appRoot:/)
  // 别在注释里写「id 覆盖」之外的第二行 insert：一行插件就够。
  assert.equal(yaml.split('- insert:').length, 2)
})

test('index.js 与 client.js：能被 JS 解析，client 用的是 ModuleLoader 工厂', async () => {
  const index = await read('index.js')
  const client = await read('client.js')
  assert.doesNotThrow(() => new Function(index.replace(/^import .*$/gm, '').replace(/^export /gm, '')))
  assert.doesNotThrow(() => new Function(client))
  assert.match(client, /window\.__ModuleLoader__\.load\(\{/)
  assert.match(client, /id: 'dsh-plugin-boundless'/)
  assert.match(client, /conversation\.session\.header\.utilities/)
  assert.match(client, /shell\.overlay/)
})

test('locale：meta.title / meta.description / meta.detail 两种语言都有', async () => {
  const expected = { en: 'docs/DETAIL.md', zh: 'docs/DETAIL.zh.md' }
  for (const lang of ['en', 'zh']) {
    const dict = JSON.parse(await read(`locale/${lang}.json`))
    assert.ok(dict.meta.title, `${lang} 缺 meta.title`)
    assert.ok(dict.meta.description.length > 30, `${lang} 的 meta.description 太短`)
    assert.equal(dict.meta.detail, expected[lang])
    // 详情文档必须真的在包里；画板插件的详情页就是一张功能图。
    const detail = await read(expected[lang])
    assert.match(detail, /!\[.+\]\(preview\.svg\)/, `${lang} 的详情文档要正好是一行图片`)
    assert.ok((await read('docs/preview.svg')).length > 500)
  }
})

test('icon.svg：是一张 SVG，且在 256KiB 之内', async () => {
  const icon = await read('icon.svg')
  assert.match(icon.trimStart(), /^<svg/)
  assert.ok(Buffer.byteLength(icon) < 256 * 1024)
  assert.match(icon, /viewBox=/)
})

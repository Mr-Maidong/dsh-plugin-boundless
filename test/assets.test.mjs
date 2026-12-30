/**
 * 静态资源这一层：白名单、目录穿越、MIME、入口文档改写。
 *
 * 这里最要紧的一条是「不越界」：`/plugins/boundless/app` 是个 prefix 路由，
 * 只要相对路径里漏掉一个 `..`，整个磁盘就都能读到了。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DOCK_PATCH_CSS,
  inspectRoot,
  mimeFor,
  readAsset,
  readFrameBridge,
  readHelpDocument,
  readIndexDocument,
  resolveAssetPath,
  weakEtag,
} from '../src/assets.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(here, 'fixtures', 'app').replace(/\\/g, '/')

test('resolveAssetPath: 空路径落到 index.html', () => {
  assert.equal(resolveAssetPath(''), 'index.html')
  assert.equal(resolveAssetPath('/'), 'index.html')
  assert.equal(resolveAssetPath('index.html'), 'index.html')
})

test('resolveAssetPath: 放行顶层文件与三个子目录', () => {
  assert.equal(resolveAssetPath('app.js'), 'app.js')
  assert.equal(resolveAssetPath('app.css'), 'app.css')
  assert.equal(resolveAssetPath('components/toast/toast.css'), 'components/toast/toast.css')
  assert.equal(resolveAssetPath('brand/mark.svg'), 'brand/mark.svg')
  assert.equal(resolveAssetPath('vendor/mermaid.min.js'), 'vendor/mermaid.min.js')
})

test('resolveAssetPath: 挡掉目录穿越', () => {
  for (const bad of [
    '../package.json',
    'a/../../b',
    'components/../../app.js',
    '..%2Fpackage.json',
    '%2e%2e/package.json',
  ]) {
    assert.equal(resolveAssetPath(bad), null, `${bad} 不该被放行`)
  }
})

test('resolveAssetPath: 挡掉 Electron 外壳与隐藏文件', () => {
  for (const bad of [
    'main.js',
    'preload.js',
    'package.json',
    'electron-builder.yml',
    '.git/config',
    '.env',
    'components/.hidden.js',
    'docs/screenshot.png',
    'scripts/check-agent.js',
  ]) {
    assert.equal(resolveAssetPath(bad), null, `${bad} 不该被放行`)
  }
})

test('resolveAssetPath: 目录本身不算资源', () => {
  assert.equal(resolveAssetPath('components'), null)
  assert.equal(resolveAssetPath('components/'), null)
})

test('mimeFor: 只认得出已知扩展名', () => {
  assert.equal(mimeFor('index.html'), 'text/html; charset=utf-8')
  assert.equal(mimeFor('vendor/mermaid.min.js'), 'text/javascript; charset=utf-8')
  assert.equal(mimeFor('brand/mark.svg'), 'image/svg+xml')
  assert.equal(mimeFor('x.woff2'), 'font/woff2')
  assert.equal(mimeFor('x.unknown'), 'application/octet-stream')
  assert.equal(mimeFor('noext'), 'application/octet-stream')
})

test('readAsset: 读得到 fixture，读不到越界路径', async () => {
  const asset = await readAsset(FIXTURE, 'app.js')
  assert.ok(asset)
  assert.match(asset.bytes.toString('utf8'), /__boundlessFixture/)
  assert.equal(await readAsset(FIXTURE, '../package.json'), null)
  assert.equal(await readAsset(FIXTURE, 'nope.js'), null)
})

test('readIndexDocument: 注入 base、隐藏 AI 坞的样式、以及页面桥', async () => {
  const doc = await readIndexDocument(FIXTURE, '/plugins/boundless/app')
  assert.ok(doc)
  const html = doc.bytes.toString('utf8')
  assert.match(html, /<base href="\/plugins\/boundless\/app\/" \/>/)
  assert.ok(html.includes(DOCK_PATCH_CSS))
  // 原来的 AI 坞节点必须还在（我们只隐藏它，不改画板源码）。
  assert.match(html, /id="aiDock"/)
  // 隐藏清单里只能有 AI 坞：`#mmWrap` 是画板自己的 Mermaid 渲染弹窗，
  // 压掉它会让用户点「Mermaid 泳道图」什么都不会发生（而 Agent 照样能画）。
  assert.doesNotMatch(DOCK_PATCH_CSS, /mmWrap/, '别把画板的 Mermaid 弹窗一起藏了')
  assert.doesNotMatch(html, /#mmWrap\s*\{/)
  // 面板顶栏和画板顶栏共用一行：画板这边要先让出等宽的空位，否则两条标题栏
  // 会叠在一起（也就是用户看到的「双层 header」）。
  assert.match(DOCK_PATCH_CSS, /#bar\s*\{[^}]*padding-left:\s*var\(--bl-head-w,[^)]*\)\s*!important/)
  assert.match(DOCK_PATCH_CSS, /#bar[^{]*\.brand[^{]*\{[^}]*display:\s*none/)
  // 画板自己的界面：鸟瞰图整块不显示、右栏不占位、属性面板是浮层且默认收起。
  assert.match(DOCK_PATCH_CSS, /#mmBlock\s*\{[^}]*display:\s*none\s*!important/)
  assert.match(DOCK_PATCH_CSS, /:root\s*\{[^}]*--rail-w:\s*0px\s*!important/)
  assert.match(DOCK_PATCH_CSS, /#viewport\s*\{[^}]*right:\s*0\s*!important/)
  assert.match(DOCK_PATCH_CSS, /#inspector\s*\{[^}]*position:\s*fixed/)
  assert.match(DOCK_PATCH_CSS, /#inspector\s*\{[^}]*pointer-events:\s*none/,
    '默认收起：收起时不该还能点到它')
  assert.match(DOCK_PATCH_CSS, /html\.bl-insp-open\s+#inspector\s*\{[^}]*pointer-events:\s*auto/)
  // DSH 浅色时把画板那套暗色 palette 整层换掉。
  // 必须是 `html:root`：只写 `html` 是 0,0,1，会被画板 `:root` 的 0,1,0 压掉，暗色下照旧纯黑。
  assert.match(DOCK_PATCH_CSS, /html:root\s*\{[^}]*--void:\s*#171717/, '暗色底不再用纯黑，改成和 DSH 面板同色')
  assert.doesNotMatch(DOCK_PATCH_CSS, /(^|\n)html\s*\{[^}]*--void/, '别退回成 specificity 不够的写法')
  assert.match(DOCK_PATCH_CSS, /html\s*#viewport\s*\{[^}]*background-image:\s*none/, '去掉那层白光暗角')
  assert.match(DOCK_PATCH_CSS, /html\s*#gridLines\s*\{[^}]*display:\s*none/, '120px 细线去掉，只留疏点')
  assert.match(DOCK_PATCH_CSS, /html\s*#gridDots\s*\{[^}]*rgba\(255, 255, 255, 0\.06\)/, '暗色下的点阵压到 6%')
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s*\{[^}]*--void:\s*#fafafa/, '浅色要和 DSH 的浅色面板同色')
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s*\{[^}]*--wire:\s*#1f2329/, '结构色在浅底上要压深')
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s*\{[^}]*color-scheme:\s*light/)
  // 画板自己的 CSS 里那些写死的「提亮」在浅色下要换成压暗（点阵最明显）。
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#gridDots\s*\{[^}]*rgba\(0, 0, 0, 0\.05\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+::-webkit-scrollbar-thumb\s*\{[^}]*#ced3da/)
  // 图层栏做成悬浮卡片：固定在画布之上、圆角描边投影，且不再把画布往右推。
  assert.match(DOCK_PATCH_CSS, /html\s+#layers\s*\{[^}]*position:\s*fixed/, '图层栏要脱离布局、浮在画布上')
  assert.match(DOCK_PATCH_CSS, /html\s+#layers\s*\{[^}]*border-radius:\s*10px/)
  // 投影只在展开时给：收起时卡片只移出视口 24px，36px 模糊的投影会漏进画布一条
  // （右侧属性面板同理）。
  assert.match(DOCK_PATCH_CSS, /html\s+body\.layers-open\s+#layers\s*\{[^}]*box-shadow:/, '展开时才有投影')
  assert.doesNotMatch(DOCK_PATCH_CSS, /html\s+#layers\s*\{[^}]*box-shadow:/, '收起时不留投影（否则画布左边挂一道影）')
  assert.match(DOCK_PATCH_CSS, /html\.bl-insp-open\s+#inspector\s*\{[^}]*box-shadow:/, '属性面板展开时才有投影')
  // 顶栏紧凑：组间距 9px → 5px；所有按键一律 26×26 的方键 —— 画板原来只给 .tool /
  // groupBtn / ungroupBtn 设了 30px，撤销、重做、复制、吸附、导入、导出比别的宽一截。
  assert.match(DOCK_PATCH_CSS, /html\s+#bar\s+\.group\s*\+\s*\.group\s*\{[^}]*margin-left:\s*5px;\s*padding-left:\s*5px/)
  assert.match(DOCK_PATCH_CSS, /html\s+#bar\s+button,\s*html\s+#bar\s+button\.tool,\s*html\s+#bar\s+#groupBtn,\s*html\s+#bar\s+#ungroupBtn\s*\{[^}]*width:\s*26px;\s*min-width:\s*26px;\s*padding:\s*0/)
  // 不再单独给对齐组留 padding（也会被统一成 26px）。
  assert.doesNotMatch(DOCK_PATCH_CSS, /#alignGroup\s+button\s*\{[^}]*padding/)
  // 删除按钮从顶栏去掉（键盘 Delete / Backspace 照旧能删）。
  assert.match(DOCK_PATCH_CSS, /html\s+#bar\s+#delBtn\s*\{[^}]*display:\s*none\s*!important/)
  // 气泡在浅色下也要换：画板自己写死了 #161616 / #2f2f2f。
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#tip\s+\.tip-in\s*\{[^}]*background:\s*var\(--plate\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#tip\s+\.tip-in\s*\{[^}]*border-color:\s*var\(--hair\)/)
  // 顶栏激活态：不再铺底，图标用 DSH 的蓝高亮（画板自己铺的是 #313134）。
  assert.match(DOCK_PATCH_CSS, /html\s+#bar\s+button\.active,\s*html\s+#bar\s+button\.active:hover,[^}]*background:\s*transparent;\s*color:\s*var\(--bl-accent,\s*var\(--sig\)\)/)
  // 画笔：开着的时候画布光标是十字，画板工具自己的激活蓝让位（同一时刻只亮一盏灯）。
  assert.match(DOCK_PATCH_CSS, /html\.bl-brush\s+#viewport,\s*html\.bl-brush\s+#viewport\s+\*\s*\{[^}]*cursor:\s*crosshair/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-brush\s+#bar\s+button\.tool\.active\s*\{[^}]*color:\s*#c8c8c8/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\.bl-brush\s+#bar\s+button\.tool\.active\s*\{[^}]*color:\s*var\(--dim\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#bar\s+button\s*\{[^}]*color:\s*var\(--dim\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#bar\s+button:hover\s*\{[^}]*color:\s*var\(--text\)/)
  // 浅色下「导入 / 导出」那种实心图标不能还是白的（白底上看不见）。
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#bar\s+button\s+\.i-solid\s*\{[^}]*color:\s*var\(--wire\)/)
  // 图层栏顶部的「图层 / 组件库」切换胶囊：画板给选中项铺的是实色 #26262b，
  // 浅色下就是一块黑板 —— 底色也要换（跟 .seg button.on 浅色态同一档），不能只改字色 / 描边。
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.lp-tab\.on\s*\{[^}]*color:\s*var\(--text\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.lp-tab\.on\s*\{[^}]*background:\s*rgba\(0, 0, 0, 0\.12\)/,
    '浅色下选中的胶囊不能继续用画板的实色黑底')
  // 图层树的选中态：画板给 .lp-row.sel .lp-name / .lp-row.canvas .lp-name 写的是白字
  // （#ffffff / #e8e8e8），浅底上等于看不见 —— 要换成 --text；悬停也不能还是 5% 白。
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.lp-row\.sel\s+\.lp-name\s*\{[^}]*color:\s*var\(--text\)/,
    '浅色下选中的图层名不能还是白字')
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.lp-row\.canvas\s+\.lp-name\s*\{[^}]*color:\s*var\(--text\)/,
    '根画布那一行的名字也不能是 #e8e8e8')
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.lp-row:hover\s*\{[^}]*background:\s*rgba\(0, 0, 0, 0\.05\)/)
  // 图层右键菜单（#lpMenu）共用的是画板的深色毛玻璃底，字跟着 --text 走 —— 浅色下
  // 深字压暗底，整张菜单看不清。要换白底 + 浅描边，悬停 / 分隔线 / 图标 / 危险项一并换。
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#lpMenu\s*\{[^}]*background:\s*rgba\(255, 255, 255, 0\.94\)/,
    '浅色下图层右键菜单不能还是深色毛玻璃底')
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#lpMenu\s*\{[^}]*box-shadow:/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#lpMenu\s+button:hover\s*\{[^}]*background:\s*rgba\(0, 0, 0, 0\.06\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#lpMenu\s+button\.danger:hover\s*\{[^}]*color:\s*#b42318/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#lpMenu\s+\.lp-sep\s*\{[^}]*background:\s*rgba\(0, 0, 0, 0\.08\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+#lpMenu\s+\.lp-mi\s*\{[^}]*stroke:\s*var\(--dim\)/)
  // 树的竖导引线（::before 的 repeating-linear-gradient 是 10% 白）也要压暗。
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.lp-row\[data-d\]:not\(\[data-d="0"\]\)::before\s*\{[^}]*rgba\(0, 0, 0, 0\.1\)/)
  // 激活规则必须写在浅色 button 字色之后，否则同权重被它压掉。
  assert.ok(DOCK_PATCH_CSS.indexOf('#bar button.active') > DOCK_PATCH_CSS.indexOf('#bar button { color: var(--dim)'), '激活规则要在浅色字色之后')
  // 底部栏的数值别那么粗（画板自己写的是 600）。
  assert.match(DOCK_PATCH_CSS, /html\s+#hint\s+\.zoom\s*\{[^}]*font-weight:\s*400/)
  assert.match(DOCK_PATCH_CSS, /html\s+#readout\s+b\s*\{[^}]*font-weight:\s*400/)
  assert.match(DOCK_PATCH_CSS, /html\s+body\.layers-open\s+#viewport\s*\{[^}]*left:\s*0/, '悬浮后画布不该再被推开')
  // 浅色下画布框 / 角标 / 画布名都要看得见。
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.canvas-region\s*\{[^}]*border-color:\s*var\(--wire-2\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.canvas-region::before\s*\{[^}]*--tk:\s*rgba\(0, 0, 0, 0\.45\)/)
  assert.match(DOCK_PATCH_CSS, /html\.bl-light\s+\.canvas-region\s*>\s*\.cv-name\s*\{[^}]*color:\s*var\(--text\)/)
  // 画布名加大两号 + 八锚 2px 圆角。
  assert.match(DOCK_PATCH_CSS, /html\s+\.canvas-region\s*>\s*\.cv-name\s*\{[^}]*font-size:\s*20px/)
  assert.match(DOCK_PATCH_CSS, /html\s+\.canvas-region\s*>\s*\.cv-handle,\s*html\s+\.handle\s*\{[^}]*border-radius:\s*2px/)
  // 素材库底部那句「拖动到画布 · 或点一下插到画布中心」不要了：整条藏掉，高度留给列表。
  assert.match(DOCK_PATCH_CSS, /html\s+#lpPaneComp\s+\.lp-foot-hint\s*\{[^}]*display:\s*none/)
  // 桥脚本必须真的注进去了，否则 Agent 驱动不了画布。
  assert.match(html, /data-boundless-bridge/)
  assert.match(html, /window\.archboard/)
  assert.match(doc.etag, /^W\//)
})

test('readFrameBridge: 桥脚本本身是可用的 JS', async () => {
  const source = await readFrameBridge()
  assert.ok(source.length > 500)
  // 语法检查：能在隔离作用域里被解析。
  assert.doesNotThrow(() => new Function(source))
  assert.match(source, /CHANNEL = 'boundless'/)
})

test('weakEtag: 内容变则 ETag 变', () => {
  const a = weakEtag(Buffer.from('one'))
  const b = weakEtag(Buffer.from('two'))
  assert.notEqual(a, b)
  assert.equal(a, weakEtag(Buffer.from('one')))
})

test('inspectRoot: 齐全 / 缺文件', async () => {
  const ok = await inspectRoot(FIXTURE)
  assert.equal(ok.ok, true)
  const bad = await inspectRoot(path.join(here, 'fixtures', 'nope').replace(/\\/g, '/'))
  assert.equal(bad.ok, false)
  assert.ok(bad.missing.includes('index.html'))
  assert.match(bad.detail, /找不到/)
})

/**
 * 接口文档不走静态资源白名单（那是给浏览器的），但仍要能读 ——
 * canvas_help 在画布没打开时靠它回答。
 */
test('readHelpDocument: 读得到 docs/agent-api.md，读不到给 null', async () => {
  const markdown = await readHelpDocument(FIXTURE)
  assert.match(markdown, /接口文档/)
  assert.equal(await readHelpDocument(path.join(here, 'fixtures', 'nope').replace(/\\/g, '/')), null)
})

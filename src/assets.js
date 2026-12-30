/**
 * 静态资源：把「无边画板」这一份纯静态前端原样发给浏览器。
 *
 * 为什么走 HTTP 路由而不是 iframe 指向 file://：
 *   - `file://` 下 IndexedDB 被禁用，而画板的工程存档就存在 IndexedDB 里；
 *   - 同源文档才能和插件的桥（postMessage / fetch）说上话。
 *
 * 为什么用 iframe 装整份画板，而不是把画板重写成 React 组件：
 *   画板是 400KB 手写 DOM 渲染器（app.js）加 70KB 样式，重写等于换一个工具。
 *   插件的职责是「把它装进 DSH」——按钮、展开、桥、Agent 工具都在这一层，
 *   画板本身一行都不用改（连它自带的 AI 坞也由父页面隐藏，不动源码）。
 *
 * 这个模块是纯函数：输入 appRoot 与请求路径，输出文件路径或 HTML。
 * 不读 ctx、不注册路由，路由在 src/api.js 里装。
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 入口文档，浏览器打开的画板页面。 */
export const INDEX_FILE = 'index.html'

/**
 * 允许暴露给浏览器的顶层条目。白名单而不是黑名单：画板目录里有
 * `main.js` / `preload.js`（Electron 外壳）、`package.json`、`.git/`、
 * `node_modules/`，这些都不该从 Web 上读得到。
 */
const ALLOWED_TOP = new Set([
  'index.html',
  'app.js',
  'app.css',
])

/** 允许整目录暴露的子目录。 */
const ALLOWED_DIRS = ['components/', 'brand/', 'vendor/']

/** 扩展名 → MIME。画板只用得到这几类，没有的直接 415。 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
}

/** @param {string} file */
export function mimeFor(file) {
  const dot = file.lastIndexOf('.')
  if (dot < 0) return 'application/octet-stream'
  return MIME[file.slice(dot).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * 把「请求路径」变成 appRoot 下的相对路径，顺便挡掉目录穿越。
 *
 * 返回 `null` 表示这个路径不该被服务（不在白名单里、有 `..`、有空字节…），
 * 调用方回 404 —— 不区分「不存在」和「不允许」，避免泄露目录结构。
 *
 * @param {string} pathname 路由前缀之后的部分，例如 `''`、`app.js`、`components/toast/toast.css`
 * @returns {string | null} appRoot 下的相对路径
 */
export function resolveAssetPath(pathname) {
  let rel = String(pathname ?? '').replace(/\\/g, '/')
  rel = rel.replace(/^\/+/, '')
  if (rel === '' || rel === '.') rel = INDEX_FILE
  // `components/` 和 `components` 都是「目录本身」，不是文件：目录不发。
  if (rel.endsWith('/')) return null

  // 解码百分号转义，拿到真正要比对的路径。
  try {
    rel = decodeURIComponent(rel)
  } catch {
    return null
  }
  if (rel.includes('\0')) return null
  // `..` 段一律拒绝：路由是 prefix 匹配，没有这层会穿到 appRoot 外面。
  if (rel.split('/').includes('..')) return null
  // 隐藏文件（.git、.DS_Store、.env…）都不发。
  if (rel.split('/').some((seg) => seg.startsWith('.'))) return null

  const allowed = ALLOWED_TOP.has(rel) || ALLOWED_DIRS.some((dir) => rel.startsWith(dir) && rel.length > dir.length)
  if (!allowed) return null
  return rel
}

/** appRoot 归一化：去掉尾部分隔符，统一正斜杠。 */
export function normalizeRoot(root) {
  return String(root ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
}

/** 读一个允许的资源；不存在或不允许都返回 `null`。 */
export async function readAsset(root, pathname) {
  const rel = resolveAssetPath(pathname)
  if (rel === null) return null
  const full = `${normalizeRoot(root)}/${rel}`
  try {
    const bytes = await readFile(full)
    return { rel, full, bytes }
  } catch {
    return null
  }
}

/**
 * 隐藏画板自带的 AI 悬浮坞。
 *
 * 画板源码里带了一个「AI 助手」原型（输入坞 + 模型配置弹窗）。在 DSH 里，
 * 对话就是 Agent 本身，页面上再挂一个自己的聊天框只会让人分不清哪个在画图；
 * 所以由父页面注入这段样式把它藏掉。改的是运行时 DOM，画板源码一个字不动。
 *
 * 只藏 AI 坞那五个 id。**别把 `#mmWrap` 加进来** —— 那是画板自己的
 * 「Mermaid 渲染」弹窗（index.html 里 Mermaid 渲染弹窗那一段）：以前从组件库的
 * 泳道图模板进去，组件库换成素材库后那个入口没了（Agent 的 mermaid 动作照旧能画）。
 * `display:none !important` 一旦压上去，弹窗就永远打不开。
 */
export const DOCK_PATCH_CSS = [
  '#aiDock, #aiBar, #aiPanel, #aiMenu, #aiCfgWrap { display: none !important; }',
  // 面板那条顶栏压在画板顶栏这一行的左边（见 client.js 的 .bl-sheetHead），
  // 所以这里给它让出等宽的空位：宽度由面板实测后经桥写成 --bl-head-w，
  // 340px 只是首帧还没测出来时的兜底（按中文文案量的）。
  // 画板自己的品牌名跟着让位 —— 名字已经在面板顶栏上写着了，
  // 留着就是同一行里写两遍，那正是「双层 header」的来源。
  '#bar { padding-left: var(--bl-head-w, 340px) !important; }',
  '#bar .brand, #bar > .group:has(> .brand) { display: none !important; }',

  // ---- 画板自己的界面：去掉鸟瞰图、属性面板改成浮层、默认收起 ----
  // 这一段里的颜色用的是**画板自己的变量**（--base / --plate / --hair…）：
  // 这段样式跑在画板的文档里，那里根本没有 --dsw-alias-* 这套 token。
  // 鸟瞰图整块（标题 + 小地图）不再显示；画板自己的 M 快捷键照旧能用，
  // 只是它开关的那块东西不再占位置。
  '#mmBlock { display: none !important; }',
  // 右侧栏不再占位，画布铺满整个宽度（--rail-w 只有这一处在用；
  // #viewport 的 right: 268px 是写死的，得单独改）。
  ':root { --rail-w: 0px !important; }',
  '#viewport { right: 0 !important; }',
  '#rightrail { width: 0 !important; border-left: 0 !important; background: transparent !important;'
  + ' overflow: visible !important; }',
  // 属性面板：贴在画布右上角的浮层，**默认收起**（面板顶栏那颗「属性」按钮
  // 经桥把 html 上的 bl-insp-open 挂上/摘掉）。收起只是移出视口 —— 画板照旧往里
  // 渲染，所以点开时内容已经是最新的，也不必改画板源码。
  '#inspector { position: fixed; right: 14px; top: calc(var(--bar-h) + 14px);'
  + ' bottom: calc(var(--hint-h) + 14px); width: 268px; z-index: 30; padding: 12px;'
  + ' border: 1px solid var(--hair); border-radius: 10px; background: var(--plate);'
  + ' overflow: auto;'
  + ' transform: translateX(calc(100% + 24px)); opacity: 0; pointer-events: none;'
  + ' transition: transform .18s ease, opacity .18s ease; }',
  // 投影只在开着的时候给：收起时卡片只移出视口 24px，36px 模糊的投影会漏进画布一条
  // （右侧这条漏的是「画布右边一道影」）。
  'html.bl-insp-open #inspector { transform: none; opacity: 1; pointer-events: auto;'
  + ' box-shadow: 0 14px 36px rgb(0 0 0 / 50%); }',
  '@media (prefers-reduced-motion: reduce) { #inspector { transition: none; } }',
  // ---- 背景板：护眼的一套 ----
  // 原来画板用的是纯黑 `#000` + 24px 点阵 + 120px 细线 + 一层白光暗角。四样叠在一起，
  // 大屏上盯着看很刺眼、也很吵。这里改成：底色取 DSH 面板同色（暗 #171717 / 浅 #fafafa，
  // 于是画布区和面板连成一片，不再有一块更黑的黑），网格只留疏点、把细线和暗角去掉。
  // 选择器都加一层：`html:root` / `html #…` 各自比画板的 `:root` / `#id` 高一级。
  // （只写 `html` 是不行的 —— 那只有 0,0,1，输给画板 `:root` 的 0,1,0，暗色下会照旧纯黑。）
  'html:root { --void: #171717; }',
  'html #viewport { background-image: none; }',
  'html #gridLines { display: none; }',
  'html #gridDots { background-image: radial-gradient(circle, rgba(255, 255, 255, 0.06) 1px, transparent 1.4px); }',

  // ---- DSH 浅色模式：画板自己只有一套暗色 palette，这里整层换成浅色 ----
  // 这套值只存在于**画板自己的文档**里：这里没有 --dsw-alias-* 可继承（那是 DSH 根元素上
  // 的变量，不会跨 iframe 传过来），所以只能写字面颜色，取值上向 DSH 的浅色主题靠。
  'html { color-scheme: dark; }',
  'html.bl-light {',
  '  color-scheme: light;',
  '  --void: #fafafa;   /* 画布外底色（跟 DSH 浅色面板同色） */',
  '  --base: #ffffff;   /* 栏底色（顶栏 / 图层栏 / 右栏） */',
  '  --plate: #ffffff;  /* 浮层底色 */',
  '  --hair: #e4e7ec;',
  '  --hair-hi: #b6bcc6;',
  '  --wire: #1f2329;   /* 结构色：边框、手柄、选中 */',
  '  --wire-2: rgba(0, 0, 0, 0.42);',
  '  --wire-3: rgba(0, 0, 0, 0.14);',
  '  --sig: #a96f08;    /* 信号色：浅底上要压深才看得清 */',
  '  --text: #1f2329;',
  '  --dim: #5b6470;',
  '  --faint: #8b939e;',
  '}',
  // 画板自己的 CSS 里还有一批写死的「往白里提一点」（悬停、选中、网格、滚动条…）——
  // 暗色下是对的，浅色下等于没有。这里按同一处重新声明一遍，把提亮换成压暗。
  // （画板源码仍然一个字不改：这些规则只在它的文档里叠一层，且只在浅色时生效。）
  'html.bl-light ::selection { background: rgba(0, 0, 0, 0.22); color: #000000; }',
  'html.bl-light ::-webkit-scrollbar-thumb { background: #ced3da; }',
  'html.bl-light ::-webkit-scrollbar-thumb:hover { background: #b6bcc6; }',
  'html.bl-light #gridDots { background-image: radial-gradient(circle, rgba(0, 0, 0, 0.05) 1px, transparent 1.4px); }',
  'html.bl-light #arrows .arrow-line.sel { filter: drop-shadow(0 0 3px rgba(0, 0, 0, 0.45)); }',
  'html.bl-light #anchors .anchor.on::after { border-color: var(--wire); }',
  'html.bl-light #marquee { background: rgba(0, 0, 0, 0.05); }',
  'html.bl-light #hint .zoomgrp button:hover { background: rgba(0, 0, 0, 0.06); }',
  'html.bl-light #hint .zoomgrp button:active { color: var(--text); }',
  'html.bl-light #inspector .step-btn:hover { background: rgba(0, 0, 0, 0.06); }',
  'html.bl-light #inspector .mini button:hover { background: rgba(0, 0, 0, 0.05); }',
  'html.bl-light #inspector .mini button:disabled { border-color: rgba(0, 0, 0, 0.12); }',
  'html.bl-light #inspector .mini.icons button.danger:hover { color: var(--text); border-color: rgba(0, 0, 0, 0.45); }',
  'html.bl-light #inspector .swatch { border-color: rgba(0, 0, 0, 0.22); }',
  'html.bl-light .seg { background: rgba(0, 0, 0, 0.03); }',
  'html.bl-light .seg button:hover { background: rgba(0, 0, 0, 0.05); }',
  'html.bl-light .seg button.on { color: var(--text); background: rgba(0, 0, 0, 0.12); }',
  'html.bl-light .lp-seg, html.bl-light .lp-search { background: rgba(0, 0, 0, 0.03); }',
  // 选中的那个胶囊：画板铺的是实色 #26262b（浅色下就是一块黑板）—— 得把底色也换掉，
  // 只改字色和描边不够。取值跟同页的 .seg button.on 浅色态一致（12% 黑），字用 --text。
  'html.bl-light .lp-tab.on { color: var(--text); background: rgba(0, 0, 0, 0.12);'
  + ' box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.08); }',
  'html.bl-light .lp-kbd { background: rgba(0, 0, 0, 0.04); }',
  'html.bl-light .lp-mini:hover, html.bl-light .lp-foot button:hover { background: rgba(0, 0, 0, 0.06); }',
  'html.bl-light .lp-row[data-d]:not([data-d="0"])::after,'
  + ' html.bl-light .lp-row.last-sib[data-d]:not([data-d="0"])::after {'
  + ' background: rgba(0, 0, 0, 0.1); border-left-color: rgba(0, 0, 0, 0.1); }',

  // ---- 图层树的选中 / 悬停 / 行尾小胶囊：画板那一套全是「往白里提」----
  // `.lp-row.sel .lp-name{color:#fff}`、`.lp-row.canvas .lp-name{color:#e8e8e8}`、
  // 5% 白悬停、白描边的小胶囊：浅底上等于没有 / 看不见。选中照画板自己的做法
  // 「只高亮文字，不加底色」—— 换成 --text（600 字重画板自己给）；根画布行同理。
  'html.bl-light .lp-row:hover { background: rgba(0, 0, 0, 0.05); }',
  'html.bl-light .lp-row.sel .lp-name { color: var(--text); }',
  'html.bl-light .lp-row.canvas .lp-name { color: var(--text); }',
  // 类型图标里写死白的只有文字元素那一档（#e5e7eb），浅色下换成次级字色。
  'html.bl-light .lp-row.text .lp-ico { color: var(--dim); }',
  'html.bl-light .lp-sub, html.bl-light .lp-badge { border-color: rgba(0, 0, 0, 0.1); background: rgba(0, 0, 0, 0.04); }',
  // 树的竖导引线（::before 的 repeating-linear-gradient 写的是 10% 白；肘线 ::after
  // 上面已经压暗了）也换成同一档的压暗灰，不然浅色下只剩半截树线。
  'html.bl-light .lp-row[data-d]:not([data-d="0"])::before { background-image:'
  + ' repeating-linear-gradient(to right, transparent 0 12px, rgba(0, 0, 0, 0.1) 12px 13px); }',

  // ---- 图层右键菜单（缩放到视窗 / 重命名 / 删除）----
  // 菜单底是画板那套深色毛玻璃（rgba(20,20,20,.78)），字却读 --text —— 浅色下 --text
  // 被我们压成了深色，深字压暗底根本看不清。浅色换白底 + 浅描边 + 轻投影；悬停 /
  // 分隔线 / 图标 / 危险项也跟着换（危险项原来写死 #f0b6ad 的浅粉字）。
  'html.bl-light #lpMenu { background: rgba(255, 255, 255, 0.94);'
  + ' box-shadow: 0 18px 44px rgba(0, 0, 0, 0.18), inset 0 0 0 1px rgba(0, 0, 0, 0.08); }',
  'html.bl-light #lpMenu button:hover { background: rgba(0, 0, 0, 0.06); }',
  'html.bl-light #lpMenu button.danger:hover { background: rgba(216, 116, 104, 0.14); color: #b42318; }',
  'html.bl-light #lpMenu .lp-sep { background: rgba(0, 0, 0, 0.08); }',
  'html.bl-light #lpMenu .lp-mi { stroke: var(--dim); }',
  'html.bl-light #lpMenu button:hover .lp-mi { stroke: var(--text); }',
  'html.bl-light #lpMenu button.danger:hover .lp-mi { stroke: #b42318; }',

  'html.bl-light .cp-grp { border-top-color: rgba(0, 0, 0, 0.08); }',
  'html.bl-light .cp-head { border-bottom-color: rgba(0, 0, 0, 0.08); }',
  'html.bl-light .cp-tile:hover, html.bl-light .cp-tpl:hover, html.bl-light .ip-tile:hover { background: rgba(0, 0, 0, 0.05); }',
  'html.bl-light .cp-thumb i { background: rgba(0, 0, 0, 0.25); }',

  // ---- 图层栏：和右边属性面板一样做成悬浮卡片 ----
  // 画板自己那条是「贴左边、推开画布」的栏（`body.layers-open #layers { transform: none }`
  // 加 `#viewport { left: 236px }`）。这里只改「收起」那一半的样子和几何：换成固定在
  // 画布之上的卡片（圆角、描边、投影、浮层底色），画布不再被推。开着的那一半不重写 ——
  // 画板那条 `body.layers-open #layers` 特异性比这里的 `html #layers` 高，正好继续生效。
  'html #layers { position: fixed; left: 14px; top: calc(var(--bar-h) + 14px); bottom: calc(var(--hint-h) + 14px);'
  + ' width: 236px; z-index: 30; border: 1px solid var(--hair); border-radius: 10px;'
  + ' background: var(--plate); overflow: hidden;'
  + ' transform: translateX(calc(-100% - 24px)); }',
  'html body.layers-open #viewport { left: 0; }',
  // 同上：收起时不留投影，否则画布左边会挂着一道影。
  'html body.layers-open #layers { box-shadow: 0 14px 36px rgb(0 0 0 / 50%); }',

  // ---- 顶栏紧凑一点 ----
  // 组与组之间原来是 9px 外边距 + 9px 内边距（一道分隔线两侧各 9px），图标键 30px 宽。
  // 收紧到 5px / 5px、方键 26px（和面板顶栏那几颗一样大），对齐组的内边距也收一档。
  'html #bar .group + .group { margin-left: 5px; padding-left: 5px; }',
  'html #bar .sep { margin: 0 1px; }',
  // 顶栏一律 26×26 的方键。画板原来只给 .tool / groupBtn / ungroupBtn 设了 30px，而
  // 撤销、重做、复制、删除、吸附、导入、导出这些走默认的 `padding: 0 8px`，宽出一截
  // （图标 18 + 内边距 16 + 边 2 = 36px）。`.tool` 和 #groupBtn 的选择器权重比
  // `html #bar button` 高，所以得单独再点一遍名；#alignGroup 那 8 颗也从 0 5px 收到 0。
  'html #bar button, html #bar button.tool, html #bar #groupBtn, html #bar #ungroupBtn'
  + ' { width: 26px; min-width: 26px; padding: 0; }',
  'html #bar { padding-right: 6px; }',
  // 删除键不在顶栏露脸了（键盘上的 Delete / Backspace 照旧能删）。
  'html #bar #delBtn { display: none !important; }',

  // ---- 顶栏的激活态 / 悬停 / 浅色下的字色 ----
  // 画板给激活的按钮铺一块实色底（#313134）—— 浅色主题下就是一块黑板。用户要的是
  // 「不要底，图标自己高亮」：底透明，图标用 **DSH 的蓝**（--bl-accent，桥从 theme
  // 消息里写进来的 static-blue-400 / 600；没有那条消息时退回画板自己的信号色）。
  // 注意顺序：浅色那条 `html.bl-light #bar button` 和这里的激活规则权重一样，
  // 谁在后面谁赢 —— 激活规则必须写在后面。
  'html.bl-light #bar button { color: var(--dim); }',
  'html.bl-light #bar button:hover { color: var(--text); background: rgba(0, 0, 0, 0.06); }',
  'html.bl-light #bar button:disabled { color: #a6adb8; }',
  'html.bl-light #bar button .i-solid { color: var(--wire); }',
  'html #bar button.active, html #bar button.active:hover,'
  + ' html #bar #snapBtn.active, html #bar #snapBtn.active:hover { background: transparent; color: var(--bl-accent, var(--sig)); }',
  // ---- 画笔 ----
  // 画笔开着的时候光标换十字；画板各工具那颗「激活蓝」让位给画笔（同一时刻只亮一盏灯）。
  'html.bl-brush #viewport, html.bl-brush #viewport * { cursor: crosshair !important; }',
  'html.bl-brush #bar button.tool.active { color: #c8c8c8; }',
  'html.bl-light.bl-brush #bar button.tool.active { color: var(--dim); }',

  // ---- 底部栏的数值别那么粗 ----
  // `#hint .zoom`（右下角那个 59%）和 `#readout b`（X / Y / 选中 / 元素）画的都是 600。
  'html #hint .zoom { font-weight: 400; }',
  'html #readout b { font-weight: 400; }',

  // ---- 气泡（tooltip）在浅色下也要跟着换 ----
  // 画板自己写死了 `#161616` 底 + `#2f2f2f` 边 + 一层很重的黑投影。
  'html.bl-light #tip .tip-in { background: var(--plate); border-color: var(--hair);'
  + ' box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18), inset 0 1px 0 rgba(255, 255, 255, 0.6); }',

  // ---- 画布框 / 画布名 / 控制锚 ----
  // 1) 浅色下画布框、四角角标、画布名原本写的都是「白」：浅底上等于看不见。
  'html.bl-light .canvas-region { border-color: var(--wire-2); }',
  'html.bl-light .canvas-region::before { --tk: rgba(0, 0, 0, 0.45); }',
  'html.bl-light .canvas-region > .cv-name { color: var(--text); border-color: rgba(0, 0, 0, 0.25); }',
  // 2) 画布名加大两号：18px → 20px（缩放倍率照旧，放大后同步变大）。
  'html .canvas-region > .cv-name { font-size: 20px; }',
  // 3) 八个控制锚给 2px 圆角：画布框的和元素的一样（画板自己写的是 `border-radius: 0`）。
  'html .canvas-region > .cv-handle, html .handle { border-radius: 2px; }',

  // ---- 素材库（左侧第二栏）：分类 chips + 图标网格 ----
  // 画板的「组件库」被桥换成了插件内置的素材库（Energy Icons，2063 个 / 12 类）。
  // 这些类全是桥自己渲染的，画板 CSS 里没有同名规则，所以只盯明暗两套颜色、别越界。
  'html .bl-lib { flex: 1; min-height: 0; display: flex; flex-direction: column; }',
  // 用户不要底部那句「拖动到画布 · 或点一下插到画布中心」：整条拿掉，让出的高度留给列表。
  'html #lpPaneComp .lp-foot-hint { display: none; }',
  // 右边留 20px 空白 + 末尾 16px 渐隐：13 个 chip 一屏放不下，得让人看出来还能往右滚。
  'html .bl-libCats { flex: none; display: flex; gap: 4px; padding: 8px 20px 7px 8px; overflow-x: auto; scrollbar-width: none;'
  + ' border-bottom: 1px solid rgba(255, 255, 255, 0.06);'
  + ' -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 16px), transparent);'
  + ' mask-image: linear-gradient(to right, #000 calc(100% - 16px), transparent); }',
  'html .bl-libCats::-webkit-scrollbar { display: none; }',
  'html .bl-libCat { flex: none; height: 22px; padding: 0 9px; border: 1px solid transparent; border-radius: 11px;'
  + ' background: rgba(255, 255, 255, 0.05); color: var(--dim); font: inherit; font-size: 11px; line-height: 20px;'
  + ' white-space: nowrap; cursor: pointer; transition: color .12s, background-color .12s; }',
  'html .bl-libCat:hover { color: var(--text); background: rgba(255, 255, 255, 0.09); }',
  'html .bl-libCat.on { color: var(--text); background: rgba(255, 255, 255, 0.16); border-color: var(--hair-hi); }',
  'html .bl-libCat:focus-visible, html .bl-libTile:focus-visible { outline: 1px solid var(--bl-accent, var(--sig)); outline-offset: 1px; }',
  // overflow-anchor: none —— content-visibility 的组从「估算高度」换成真实高度的瞬间，
  // Chrome 的滚动锚定会把 scrollTop 拉去别处（见过一次从 0 跳到两万多）；列表只跟手指滚。
  'html .bl-libList { flex: 1; min-height: 0; overflow-y: auto; padding: 0 8px 10px; overflow-anchor: none; }',
  'html .bl-libSec + .bl-libSec { margin-top: 8px; }',
  // 2063 个格子一起排版 / 上色要三四秒；让浏览器只算屏幕里那几组，滚到哪算哪（实测回落到 ~100ms）。
  'html .bl-libSec { content-visibility: auto; contain-intrinsic-size: auto 2400px; }',
  'html .bl-libHead { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; gap: 6px; height: 30px;'
  + ' margin: 0 -8px; padding: 0 8px; background: var(--plate); font-size: 11.5px; letter-spacing: 0.06em; color: var(--dim); }',
  'html .bl-libHead i { margin-left: auto; font: 11px/1 var(--app-system); font-style: normal; color: var(--faint);'
  + ' font-variant-numeric: tabular-nums; }',
  'html .bl-libGrid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 5px; }',
  'html .bl-libTile { min-width: 0; height: 58px; padding: 4px 2px 2px; display: flex; flex-direction: column; align-items: center;'
  + ' justify-content: center; gap: 4px; border: 1px solid transparent; border-radius: 6px; background: transparent;'
  + ' color: var(--dim); font: inherit; cursor: grab; transition: color .12s, background-color .12s, border-color .12s; }',
  'html .bl-libTile:hover { color: var(--text); background: rgba(255, 255, 255, 0.055); border-color: var(--hair); }',
  'html .bl-libTile:active { cursor: grabbing; }',
  'html .bl-libIco { width: 26px; height: 26px; flex: none; background-color: currentColor;'
  + ' -webkit-mask: var(--bl-ico) center / contain no-repeat; mask: var(--bl-ico) center / contain no-repeat; }',
  'html .bl-libName { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10px;'
  + ' line-height: 12px; color: inherit; }',
  'html .bl-libEmpty, html .bl-libState { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;'
  + ' gap: 6px; padding: 26px 16px; text-align: center; font-size: 12px; line-height: 1.7; color: var(--faint); }',
  'html .bl-libEmpty b { font-weight: 500; color: var(--dim); }',
  'html .bl-libRetry { height: 26px; padding: 0 12px; border: 1px solid var(--hair-hi); border-radius: 6px; background: transparent;'
  + ' color: var(--text); font: inherit; font-size: 12px; cursor: pointer; }',
  'html .bl-libRetry:hover { background: rgba(255, 255, 255, 0.06); }',
  'html.bl-light .bl-libCats { border-bottom-color: rgba(0, 0, 0, 0.08); }',
  'html.bl-light .bl-libCat { background: rgba(0, 0, 0, 0.045); }',
  'html.bl-light .bl-libCat:hover { background: rgba(0, 0, 0, 0.075); }',
  'html.bl-light .bl-libCat.on { background: rgba(0, 0, 0, 0.1); border-color: rgba(0, 0, 0, 0.18); }',
  'html.bl-light .bl-libTile:hover { background: rgba(0, 0, 0, 0.05); border-color: var(--hair); }',
  'html.bl-light .bl-libRetry:hover { background: rgba(0, 0, 0, 0.05); }',
].join('\n')

/** 注入到 index.html 末尾的补丁：隐藏 AI 坞 + 告诉画板它被嵌在 DSH 里。 */
function patchIndexHtml(html, frameBridge) {
  const head = [
    '<style data-boundless-patch>',
    DOCK_PATCH_CSS,
    '</style>',
  ].join('\n')
  const withStyle = html.includes('</head>')
    ? html.replace('</head>', `${head}\n</head>`)
    : `${head}\n${html}`
  if (!frameBridge) return withStyle
  // 桥放在 `<head>` 里：它只挂监听、不碰 DOM，越早挂上越不容易漏掉握手。
  const script = `<script data-boundless-bridge>\n${frameBridge}\n</script>`
  return withStyle.includes('</head>')
    ? withStyle.replace('</head>', `${script}\n</head>`)
    : `${script}\n${withStyle}`
}

/** 画板页里的桥脚本：与插件同包，跟着插件一起走。 */
const FRAME_BRIDGE_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'client',
  'frame-bridge.js',
)

/**
 * 读桥脚本。读不到不算致命：页面还能用，只是 Agent 驱动不了它，
 * 所以调用方把失败降级成「没有桥」并让面板显示出原因。
 */
export async function readFrameBridge() {
  try {
    return await readFile(FRAME_BRIDGE_FILE, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 画板自己的接口文档（`docs/agent-api.md`）。
 *
 * 它不在静态资源白名单里 —— 那是给浏览器看的目录，文档是给模型看的。
 * 用它的场合只有一个：Agent 还没打开画布就问「这个动作怎么写字段」，
 * 这时候去问画布是问不到的（画布根本不在），但答案就躺在磁盘上。
 *
 * @param {string} root
 * @returns {Promise<string | null>}
 */
export async function readHelpDocument(root) {
  try {
    return await readFile(`${normalizeRoot(root)}/docs/agent-api.md`, 'utf8')
  } catch {
    return null
  }
}

/**
 * 入口文档：读 index.html、改几处、算 ETag。
 *
 * 改的地方：
 *   1. `<base href="...">`：把相对资源钉死在 /plugins/boundless/app/ 下，
 *      不然从任何别的路径打开时 app.css / app.js 会 404；
 *   2. 隐藏画板自带 AI 坞的样式；
 *   3. 注入 `frame-bridge.js`（画板源码不改，靠它对外公开的控制台接口对话）。
 *
 * @param {string} root
 * @param {string} basePath 路由前缀，例如 `/plugins/boundless/app`
 * @returns {Promise<{bytes: Buffer, etag: string} | null>}
 */
export async function readIndexDocument(root, basePath) {
  const asset = await readAsset(root, INDEX_FILE)
  if (asset === null) return null
  const base = `${String(basePath).replace(/\/+$/, '')}/`
  const frameBridge = await readFrameBridge()
  const html = patchIndexHtml(asset.bytes.toString('utf8').replace(
    '<meta charset="utf-8" />',
    `<meta charset="utf-8" />\n<base href="${base}" />`,
  ), frameBridge)
  const bytes = Buffer.from(html, 'utf8')
  return { bytes, etag: weakEtag(bytes) }
}

/** 弱 ETag：内容变了 ETag 就变，名字不变也照样重新拉。 */
export function weakEtag(bytes) {
  return `W/"${createHash('sha1').update(bytes).digest('base64url')}"`
}

/**
 * 诊断用：appRoot 里到底有没有一份可用的画板。
 * @param {string} root
 * @returns {Promise<{ok: boolean, missing: string[], detail: string}>}
 */
export async function inspectRoot(root) {
  const missing = []
  for (const rel of [INDEX_FILE, 'app.js', 'app.css', 'components/agent-schema.js']) {
    const asset = await readAsset(root, rel)
    if (asset === null) missing.push(rel)
  }
  return {
    ok: missing.length === 0,
    missing,
    detail: missing.length === 0
      ? `${normalizeRoot(root)}：画板资源齐全`
      : `${normalizeRoot(root)} 里找不到 ${missing.join('、')}，画板打不开`,
  }
}

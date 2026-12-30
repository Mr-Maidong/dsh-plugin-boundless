/**
 * 画板页里的桥（注入到无边画板页面的第一个脚本）。
 *
 * 它做十件事：
 *   1. 告诉父页面「我加载好了、window.archboard 挂上了」（带 nonce 的握手）；
 *   2. 收父页面的 `call` 消息 → 调 `window.archboard.call(tool, args)` → 把结果回过去；
 *   3. 焦点在画布里时，把 Esc 转给父页面（面板要能收起来）；
 *   4. 收 `headWidth`，写成 `--bl-head-w`：面板顶栏要和画板顶栏共用一行，
 *      得先在画板这一行里给它留出等宽的空位（样式见 src/assets.js）；
 *   5. 收 `inspector`，按需挂/摘 `html` 上的 `bl-insp-open`（属性面板默认收起）；
 *   6. 图层栏：画板自己开画板时就把 `body.layers-open` 挂上了（要的是「默认隐藏」），
 *      所以由这里摘掉；之后画板自己（⌘\ / ⌘K）或面板那颗按钮改了都回报给面板。
 *   7. 界面上的快捷键标签：把画板写死的 Mac 记号 `⌘` 改成 `Ctrl+` —— 它的组合键判断本来就是
 *      `ev.metaKey || ev.ctrlKey`，Windows 上 Ctrl 一直按得出来，只是标签没跟着换。
 *   8. 收 `theme`：DSH 是浅色时给 `html` 挂 `bl-light`，让注入样式把画板那套暗色 palette
 *      整层换成浅色。
 *   9. 往顶栏最右侧（画板自己「导入 / 导出」那一组的末尾）放一颗「导出 PNG」按钮：
 *      它长在画板自己的那一行里，用的是画板自己的按键样式与气泡，点了把消息转给面板 ——
 *      真正落盘的那套流程（`canvas_export` 同一个实现）在面板那边。
 *  10. 盯画板 DOM 上的选中态（`#viewport .el.selected` / `#arrows .arrow-line.sel`），
 *      选区一变就把选中的 id 报给面板 —— 面板据此自动弹出 / 收起属性面板。
 *
 * 隐藏画板自带 AI 坞的样式不在这里：那段 CSS 由 Host 在**发出 index.html 时**
 * 就拼进 `<head>` 了（见 src/assets.js 的 DOCK_PATCH_CSS），比任何运行时注入都早，
 * 也不会在首帧闪一下那个坞。
 *
 * 画板源码一个字不改：这里用的是它自己对外公开的控制台接口。
 * 也就是说：模型调 `create({type:'card'})` 和用户用鼠标画一张卡片，
 * 走的是同一条链路 —— 同样的撤销历史、同样的 IndexedDB 存档。
 */
;(function () {
  'use strict'

  var CHANNEL = 'boundless'
  var nonce = null
  var archboard = null
  var readySent = false

  function post(message) {
    try {
      window.parent.postMessage(Object.assign({ channel: CHANNEL, nonce: nonce }, message), window.location.origin)
    } catch (error) {
      /* 父页面没了就算了 */
    }
  }

  function pickArchboard() {
    return window.archboard || window.boundless || window.agent || null
  }

  /* --------------------------------------------------------------- 图层栏 */

  var layersReady = false
  // 只做一次「默认隐藏」：摘掉之后用户再按 ⌘\ / ⌘K 就不归我们管了。
  var layersDefaultHid = false

  function layersOpen() {
    return !!(document.body && document.body.classList && document.body.classList.contains('layers-open'))
  }

  function reportLayers() {
    post({ type: 'layers', open: layersOpen() })
  }

  /**
   * 画板在 `bindChrome()` 里无条件 `body.classList.add('layers-open')` —— 它自己的默认
   * 是「开着」，用户要的是「默认隐藏」。
   *
   * 这里原本是「等 DOMContentLoaded 再摘一次」。但画板的 `boot()` 里现在要先
   * `await loadStored()`（IndexedDB），`bindChrome()` 可能晚于 DOMContentLoaded 才跑 ——
   * 那一次摘就落空了，用户看到侧栏默认开着。所以改成：挂一个 body class 的观察器，
   * 在它第一次把 `layers-open` 挂上时摘掉（只摘这一次），之后不再插手 ——
   * ⌘\ 和 ⌘K 走的是同一个 class，状态照原样回报给面板。
   */
  function bootLayers() {
    if (!document.body || !document.body.classList) return
    if (!layersReady) {
      layersReady = true
      if (typeof MutationObserver === 'function') {
        new MutationObserver(onBodyClassChanged).observe(document.body, { attributes: true, attributeFilter: ['class'] })
      }
    }
    hideDefaultLayers()
    reportLayers()
  }

  function onBodyClassChanged() {
    hideDefaultLayers()
    reportLayers()
  }

  function hideDefaultLayers() {
    if (layersDefaultHid) return
    if (!document.body || !document.body.classList) return
    if (typeof document.body.classList.contains === 'function'
      && !document.body.classList.contains('layers-open')) return
    document.body.classList.remove('layers-open')
    layersDefaultHid = true
    reportLayers()
  }

  function whenBody(fn) {
    if (document.body) { fn(); return }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true })
    else window.setTimeout(fn, 0)
  }

  /* ------------------------------------------------- 选中态 → 自动开合属性面板 */

  /**
   * 画板没有对外暴露「选区变了」的事件（`window.archboard` 只有命令），但选区在 DOM 上
   * 是看得见的：`syncSelection()` 给选中的元素节点挂 `.el.selected`，选中的连线是
   * `#arrows .arrow-line.sel`（带 `data-arrow`）。所以这里只读 class，不碰画板内部状态：
   * 观察 `document.body` 的 class / 子节点变化 → 重新数一遍选中的 id → 变了就报给面板。
   *
   * 面板那边收到 `selection` 才决定属性面板开不开：有选中 → 自动弹出，清空选中 → 自动
   * 隐藏。这里只管「报事实」，不直接动 `bl-insp-open`（那个 class 仍由面板的 inspector
   * 消息说了算，用户手动点顶栏「属性」按钮的逻辑不变）。
   */
  var selReady = false
  var lastSelKey = null

  function selectionIds() {
    var ids = []
    if (typeof document.querySelectorAll !== 'function') return ids
    var nodes
    try { nodes = document.querySelectorAll('#viewport .el.selected') } catch (error) { nodes = [] }
    for (var i = 0; i < (nodes ? nodes.length : 0); i++) {
      var node = nodes[i]
      var id = node && node.dataset ? node.dataset.id : null
      if (!id && node && typeof node.getAttribute === 'function') id = node.getAttribute('data-id')
      if (id) ids.push(String(id))
    }
    var arrows
    try { arrows = document.querySelectorAll('#arrows .arrow-line.sel') } catch (error) { arrows = [] }
    for (var j = 0; j < (arrows ? arrows.length : 0); j++) {
      var line = arrows[j]
      var aid = line && typeof line.getAttribute === 'function' ? line.getAttribute('data-arrow') : null
      if (aid) ids.push(String(aid))
    }
    return ids
  }

  function reportSelection(force) {
    var ids = selectionIds()
    var key = ids.slice().sort().join('|')
    if (!force && key === lastSelKey) return
    lastSelKey = key
    post({ type: 'selection', ids: ids, count: ids.length })
  }

  function bootSelection() {
    if (selReady) return
    if (!document.body || typeof MutationObserver !== 'function') return
    if (typeof document.querySelectorAll !== 'function') return
    selReady = true
    try {
      new MutationObserver(function () { reportSelection(false) }).observe(document.body, {
        subtree: true, attributes: true, attributeFilter: ['class'], childList: true,
      })
    } catch (error) { /* 观察器起不来就只在握手时报一次 */ }
    reportSelection(true)
  }

  /* ------------------------------------------------- 快捷键标签：⌘ → Ctrl+ */

  /**
   * 画板判断组合键用的是 `const mod = ev.metaKey || ev.ctrlKey`（app.js 里那一句），
   * 也就是 Windows 上 `Ctrl+\`、`Ctrl+K` 本来就按得出来 —— 只是它把标签一律写成 Mac 的
   * `⌘`。这里只改「露给人看的字」：文字节点，以及 `title` / `data-tip`（画板自己的气泡是
   * 从 `data-tip` 取的，首悬停还会把自己把 `title` 搬进去，所以两个都要改）。
   *
   * 只走这几个容器 —— 顶栏、底部提示栏、图层栏、toast 宿主：它们才放快捷键文案。
   * 不碰 `#viewport`（画布内容里真有个 ⌘ 字符的话不该被改写）与检查器（那里显示的是
   * 元素的属性值）。
   */
  var LABEL_HOSTS = ['#bar', '#hint', '#layers', '#toastHost']

  /* ------------------------------------------------- 顶栏最右侧的「导出 PNG」 */

  /**
   * 放最右侧而不是面板顶栏里：面板顶栏压在画板这一行的左边，右边那一组
   * （`.group.right`，`margin-left: auto`）才是这一行的末尾，图标也才和
   * 「导入 / 导出工程包」并排。按钮不写 id 之外的东西，样式由画板自己的
   * `#bar button` 规则给，气泡由它自己的 `data-tip` 机制给。
   *
   * 画板那一组是 `BB.mount('topbar', …)` 搭出来的 —— 但那句在 `boot()` 的
   * `await loadStored()`（IndexedDB）之后才跑，可能晚于 `DOMContentLoaded`。
   * 所以这里不能只试一次：没等到 `#bar .group.right` 就隔 120ms 再试，最多 ~10 秒。
   */
  var EXPORT_ICON = '<svg class="i" viewBox="0 0 16 16" fill="none" stroke="currentColor"'
    + ' stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M8 2.6v7.6"/><path d="M5.1 7.5 8 10.4l2.9-2.9"/>'
    + '<path d="M2.6 11.2v1.8A1.4 1.4 0 0 0 4 14.4h8a1.4 1.4 0 0 0 1.4-1.4v-1.8"/></svg>'
  var exportButtonAdded = false

  function bootExportButton() {
    if (exportButtonAdded) return
    if (typeof document.getElementById !== 'function') return
    if (document.getElementById('blExportBtn')) return
    if (typeof document.querySelector !== 'function' || typeof document.createElement !== 'function') return
    var host = document.querySelector('#bar .group.right')
    if (!host || typeof host.appendChild !== 'function') return
    var button = document.createElement('button')
    button.id = 'blExportBtn'
    button.type = 'button'
    button.setAttribute('data-tip', '导出 PNG')
    button.setAttribute('aria-label', '导出 PNG')
    button.innerHTML = EXPORT_ICON
    if (typeof button.addEventListener === 'function') {
      button.addEventListener('click', function () {
        post({ type: 'export' })
      })
    }
    host.appendChild(button)
    exportButtonAdded = true
  }

  /**
   * 画板的顶栏是 `await loadStored()` 之后才 `BB.mount('topbar', …)` 出来的，所以
   * 「DOMContentLoaded 时跑一遍」对我们不够：快捷键标签（⌘ → Ctrl+）、导出按钮、
   * 默认隐藏图层栏，这三件事都要等顶栏真出现之后补做一次。
   */
  function watchLateInit(deadline) {
    if (typeof document.querySelector !== 'function') return
    if (exportButtonAdded) return
    bootExportButton()
    if (exportButtonAdded) {
      relabelAll()
      bootBrushButton(deadline)
      hideDefaultLayers()
      reportLayers()
      return
    }
    if (Date.now() > deadline) return
    window.setTimeout(function () { watchLateInit(deadline) }, 120)
  }

  function relabel(text) {
    return text.indexOf('⌘') === -1 ? text : text.split('⌘').join('Ctrl+')
  }

  function relabelAttrs(el) {
    if (!el.getAttribute || !el.setAttribute) return
    var names = ['title', 'data-tip']
    for (var i = 0; i < names.length; i++) {
      var value = el.getAttribute(names[i])
      if (typeof value === 'string' && value.indexOf('⌘') !== -1) el.setAttribute(names[i], relabel(value))
    }
  }

  function relabelTree(node) {
    if (!node) return
    if (node.nodeType === 3) {
      if (typeof node.nodeValue === 'string' && node.nodeValue.indexOf('⌘') !== -1) node.nodeValue = relabel(node.nodeValue)
      return
    }
    if (node.nodeType !== 1) return
    relabelAttrs(node)
    var kids = node.childNodes
    if (!kids) return
    for (var i = 0; i < kids.length; i++) relabelTree(kids[i])
  }

  function relabelAll() {
    if (typeof document.querySelector !== 'function') return
    for (var i = 0; i < LABEL_HOSTS.length; i++) {
      var host = document.querySelector(LABEL_HOSTS[i])
      if (host) relabelTree(host)
    }
    // 气泡是运行中才冒出来的（例如「剪贴板为空 · 先 ⌘C 复制元素」），盯着 toast 宿主。
    var toasts = document.querySelector('#toastHost')
    if (toasts && typeof MutationObserver === 'function') {
      new MutationObserver(function () { relabelTree(toasts) })
        .observe(toasts, { childList: true, subtree: true, characterData: true })
    }
  }

  function announce() {
    archboard = pickArchboard()
    if (!archboard) return false
    readySent = true
    post({ type: 'ready', toolCount: null })
    return true
  }

  /** 画板把接口挂在 window.archboard 上；造不出来就一直等，等到再报 ready。 */
  function waitForArchboard(deadline) {
    if (announce()) return
    if (Date.now() > deadline) return
    window.setTimeout(function () { waitForArchboard(deadline) }, 100)
  }

  /* ---------------------------------------------------------------- 画笔 */

  /**
   * 操作工具里多一支「画笔」：点一下进入自由绘制，在画布上按住拖就能画。
   *
   * 画完的一笔走画板自己的接口落成内容（`archboard.call('create', {type:'image'})`，
   * src 是内联 SVG 的 data URL）—— 于是它能被选中 / 拖动 / 删除、跟着工程一起存档，
   * 导出 PNG 也带得走；画板源码一个字不改。
   *
   * 画的过程不走画板那套工具状态（它没把 setTool 露出来）：在 window 的捕获阶段把
   * 落在 #viewport 里的 pointerdown 截下来，预览画在 #stage 里自己那层 svg 上（所以
   * 平移 / 缩放时跟着画布走），松手再一次性落成元素。
   */
  var BRUSH_ICON = '<svg class="i" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4"'
    + ' stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M2.5 13.5l.5-2.7L10.4 3.4a1.55 1.55 0 0 1 2.2 0l.1.1a1.55 1.55 0 0 1 0 2.2L5.3 13z"/>'
    + '<path d="M9.2 4.6l2.2 2.2"/></svg>'
  var BRUSH_WIDTH = 2.6
  var BRUSH_FALLBACK = '#60a5fa'

  var brushButton = null
  var brushOn = false
  var brushLayer = null
  var brushPath = null
  var brushPoints = []
  var brushPointerId = null

  /** 画笔的墨色：跟着 DSH 的激活蓝（theme 消息里送来的 --bl-accent）。 */
  function brushAccent() {
    var color = ''
    try {
      var rootStyle = window.getComputedStyle(document.documentElement)
      if (rootStyle && typeof rootStyle.getPropertyValue === 'function') color = rootStyle.getPropertyValue('--bl-accent')
    } catch (error) { color = '' }
    color = String(color || '').trim()
    return color || BRUSH_FALLBACK
  }

  function fmtBrush(value) {
    return String(Math.round(value * 100) / 100)
  }

  /** 一笔的 path：中间点用二次贝塞尔穿过，比折线顺；只有一点时画一个「点」。 */
  function brushPathData(points) {
    if (!points.length) return ''
    if (points.length === 1) return 'M' + fmtBrush(points[0].x) + ' ' + fmtBrush(points[0].y) + 'l0.01 0'
    var d = 'M' + fmtBrush(points[0].x) + ' ' + fmtBrush(points[0].y)
    for (var i = 1; i < points.length - 1; i++) {
      var mx = (points[i].x + points[i + 1].x) / 2
      var my = (points[i].y + points[i + 1].y) / 2
      d += 'Q' + fmtBrush(points[i].x) + ' ' + fmtBrush(points[i].y) + ' ' + fmtBrush(mx) + ' ' + fmtBrush(my)
    }
    var last = points[points.length - 1]
    return d + 'L' + fmtBrush(last.x) + ' ' + fmtBrush(last.y)
  }

  /** 这一笔的外接框（含线宽的一半 + 圆头余量，圆头才不会被切）。 */
  function brushBounds(points) {
    var pad = BRUSH_WIDTH / 2 + 1
    var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
    for (var i = 0; i < points.length; i++) {
      if (points[i].x < x0) x0 = points[i].x
      if (points[i].y < y0) y0 = points[i].y
      if (points[i].x > x1) x1 = points[i].x
      if (points[i].y > y1) y1 = points[i].y
    }
    return { x: x0 - pad, y: y0 - pad, w: Math.max(1, x1 - x0 + pad * 2), h: Math.max(1, y1 - y0 + pad * 2) }
  }

  /** 屏幕坐标 → #stage 里的局部坐标（画板元素的 x / y 就是这套坐标）。 */
  function brushPoint(event) {
    var stage = document.getElementById('stage')
    if (!stage || typeof stage.getBoundingClientRect !== 'function') return null
    var rect = stage.getBoundingClientRect()
    var scale = 0
    try {
      var transform = window.getComputedStyle(stage).transform
      var match = transform && /matrix\(([^)]+)\)/.exec(transform)
      if (match) scale = Number(match[1].split(',')[0])
    } catch (error) { scale = 0 }
    if (!(scale > 0)) scale = stage.offsetWidth ? rect.width / stage.offsetWidth : 1
    if (!(scale > 0)) scale = 1
    return { x: (event.clientX - rect.left) / scale, y: (event.clientY - rect.top) / scale }
  }

  /** 预览层：挂在 #stage 里（跟着平移 / 缩放），不接事件、盖在元素上面。 */
  function brushLayerFor(stage) {
    if (brushLayer && brushLayer.parentNode === stage) return brushLayer
    var layer = document.getElementById('blBrushLayer')
    if (!layer) {
      if (typeof document.createElementNS !== 'function') return null
      layer = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      layer.setAttribute('id', 'blBrushLayer')
      layer.setAttribute('style', 'position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;pointer-events:none;z-index:5')
      stage.appendChild(layer)
    }
    brushLayer = layer
    return layer
  }

  function brushDown(event) {
    if (!brushOn || brushPointerId !== null) return
    if (event.button != null && event.button !== 0) return
    var viewport = document.getElementById('viewport')
    var target = event.target
    if (!viewport || !target) return
    if (typeof viewport.contains === 'function' ? !viewport.contains(target) : target !== viewport) return
    var point = brushPoint(event)
    if (!point) return
    // 这一下归画笔：别让画板把它当成选择 / 拖动。
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
    if (typeof event.preventDefault === 'function') event.preventDefault()
    var stage = document.getElementById('stage')
    var layer = stage ? brushLayerFor(stage) : null
    if (!layer || typeof document.createElementNS !== 'function') return
    brushPointerId = event.pointerId == null ? -1 : event.pointerId
    brushPoints = [point]
    brushPath = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    brushPath.setAttribute('fill', 'none')
    brushPath.setAttribute('stroke', brushAccent())
    brushPath.setAttribute('stroke-width', String(BRUSH_WIDTH))
    brushPath.setAttribute('stroke-linecap', 'round')
    brushPath.setAttribute('stroke-linejoin', 'round')
    brushPath.setAttribute('d', brushPathData(brushPoints))
    layer.appendChild(brushPath)
  }

  function brushMove(event) {
    if (brushPointerId === null) return
    if (event.pointerId !== brushPointerId) return
    var point = brushPoint(event)
    if (!point) return
    var last = brushPoints[brushPoints.length - 1]
    // 太近的点不要（不到 1.2 个画布像素）：省得一笔塞几千个点。
    if (last && Math.abs(point.x - last.x) + Math.abs(point.y - last.y) < 1.2) return
    brushPoints.push(point)
    if (brushPath) brushPath.setAttribute('d', brushPathData(brushPoints))
  }

  /** 把正在画的预览擦掉（取消 / 换工具时用）。 */
  function brushCancel() {
    brushPointerId = null
    brushPoints = []
    if (brushPath && brushPath.parentNode && typeof brushPath.parentNode.removeChild === 'function') {
      brushPath.parentNode.removeChild(brushPath)
    }
    brushPath = null
  }

  /** 一笔画完：变成画板里的一张「内联 SVG 图片」元素。 */
  function commitBrush(points) {
    if (!points.length) return
    if (!archboard) archboard = pickArchboard()
    if (!archboard || typeof archboard.call !== 'function') return
    var box = brushBounds(points)
    var width = Math.max(8, Math.ceil(box.w))
    var height = Math.max(8, Math.ceil(box.h))
    var viewX = Math.round(box.x * 100) / 100
    var viewY = Math.round(box.y * 100) / 100
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '"'
      + ' viewBox="' + viewX + ' ' + viewY + ' ' + width + ' ' + height + '">'
      + '<path d="' + brushPathData(points) + '" fill="none" stroke="' + brushAccent() + '" stroke-width="' + BRUSH_WIDTH + '"'
      + ' stroke-linecap="round" stroke-linejoin="round"/></svg>'
    var result = null
    try {
      result = archboard.call('create', {
        type: 'image', x: viewX, y: viewY, w: width, h: height, fit: 'fill',
        src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg),
      })
    } catch (error) { result = null }
    if (!result || result.ok !== true) return
    // 新元素默认会被选中：不放开的话画笔每画一笔都多一圈选择框 / 手柄。
    try { archboard.call('select', { ids: [] }) } catch (error) { /* 忽略 */ }
  }

  function brushUp(event) {
    if (brushPointerId === null) return
    if (event.pointerId !== brushPointerId) return
    var points = brushPoints
    brushPointerId = null
    brushPoints = []
    if (brushPath && brushPath.parentNode && typeof brushPath.parentNode.removeChild === 'function') {
      brushPath.parentNode.removeChild(brushPath)
    }
    brushPath = null
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
    commitBrush(points)
  }

  function setBrush(on) {
    var next = on === true
    if (brushOn === next) return
    brushOn = next
    var root = document.documentElement
    if (root && root.classList && typeof root.classList.toggle === 'function') root.classList.toggle('bl-brush', next)
    if (brushButton && brushButton.classList && typeof brushButton.classList.toggle === 'function') {
      brushButton.classList.toggle('active', next)
      if (typeof brushButton.setAttribute === 'function') brushButton.setAttribute('aria-pressed', next ? 'true' : 'false')
    }
    if (!next) brushCancel()
  }

  /** 画笔键插在操作工具那一组的末尾（画板自己那一组工具按钮后面）。 */
  function bootBrushButton(deadline) {
    if (brushButton) return
    if (typeof document.querySelector !== 'function' || typeof document.createElement !== 'function') return
    var anchor = document.querySelector('#bar button[data-tool="canvas"]')
      || document.querySelector('#bar button[data-tool="select"]')
    var host = anchor && anchor.parentElement
    if (!host || typeof host.appendChild !== 'function') {
      if (Date.now() <= deadline) window.setTimeout(function () { bootBrushButton(deadline) }, 120)
      return
    }
    var button = document.createElement('button')
    button.id = 'blBrushBtn'
    button.type = 'button'
    button.setAttribute('data-tip', '画笔：在画布上按住拖，随手画')
    button.setAttribute('aria-label', '画笔')
    button.setAttribute('aria-pressed', 'false')
    button.innerHTML = BRUSH_ICON
    if (typeof button.addEventListener === 'function') {
      button.addEventListener('click', function (event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault()
        setBrush(!brushOn)
      })
    }
    host.appendChild(button)
    brushButton = button
  }

  /**
   * 执行一次画布动作。`archboard.call` 对绝大多数动作是同步返回的，
   * `exportPNG` 这类返回 Promise —— 两种都兜住。
   */
  function run(callId, tool, args) {
    if (!archboard) archboard = pickArchboard()
    if (!archboard || typeof archboard.call !== 'function') {
      post({ type: 'result', callId: callId, ok: false, error: { code: 'no_api', message: '画板还没准备好（window.archboard 不可用）' } })
      return
    }
    if (tool === 'call') {
      post({ type: 'result', callId: callId, ok: false, error: { code: 'bad_tool', message: '不接受 tool:"call"' } })
      return
    }
    var result
    try {
      result = archboard.call(tool, args || {})
    } catch (error) {
      post({ type: 'result', callId: callId, ok: false, error: { code: 'exception', message: String(error && error.message || error) } })
      return
    }
    if (result && typeof result.then === 'function') {
      result.then(function (value) {
        post({ type: 'result', callId: callId, ok: true, result: value })
      }, function (error) {
        post({ type: 'result', callId: callId, ok: false, error: { code: 'exception', message: String(error && error.message || error) } })
      })
      return
    }
    post({ type: 'result', callId: callId, ok: true, result: result })
  }

  window.addEventListener('message', function (event) {
    if (event.origin !== window.location.origin) return
    if (event.source !== window.parent) return
    var data = event.data
    if (!data || typeof data !== 'object' || data.channel !== CHANNEL) return

    if (data.type === 'handshake') {
      // 父页面每次握手都带同一个 nonce；换了 nonce 就是换了面板，重新认。
      if (nonce !== null && data.nonce !== nonce) return
      nonce = typeof data.nonce === 'string' ? data.nonce : null
      // 图层栏的现状要报给面板：bootLayers 可能比这次握手先跑完，那次上报没人接，
      // 所以握手时再报一次（反过来 bootLayers 晚于握手时，它自己会报）。
      if (readySent) post({ type: 'ready' })
      else waitForArchboard(Date.now() + 15_000)
      if (layersReady) reportLayers()
      // 选中的现状同理：重握手（换了面板 / iframe 重载）后面板那边可能还不知道。
      if (selReady) reportSelection(true)
      return
    }
    if (nonce === null || data.nonce !== nonce) return

    if (data.type === 'call' && typeof data.callId === 'string') {
      run(data.callId, String(data.tool || ''), data.args)
      return
    }

    // 面板顶栏压在本页顶栏这一行的左边，实测多宽就在这边留多宽。
    if (data.type === 'headWidth') {
      var width = Math.round(Number(data.width))
      if (!isFinite(width) || width <= 0) return
      var headRoot = document.documentElement
      if (headRoot && headRoot.style && typeof headRoot.style.setProperty === 'function') {
        headRoot.style.setProperty('--bl-head-w', Math.min(width, 640) + 'px')
      }
      return
    }

    // 属性面板开合：置的是 `html` 上的一个 class，样式在 src/assets.js 里。
    // 面板收起时只是移出视口，画板照旧往里面渲染，所以点开就是最新的内容。
    if (data.type === 'inspector') {
      var inspRoot = document.documentElement
      if (inspRoot && inspRoot.classList && typeof inspRoot.classList.toggle === 'function') {
        inspRoot.classList.toggle('bl-insp-open', data.open === true)
      }
      return
    }

    // 图层栏：改的是画板自己的那个 class（⌘\ / ⌘K 用同一个），改完由 observer 回报，
    // 面板那颗按钮跟着亮/灭，两边不会各记各的账。
    if (data.type === 'layers') {
      if (document.body && document.body.classList && typeof document.body.classList.toggle === 'function') {
        document.body.classList.toggle('layers-open', data.open === true)
      }
      return
    }

    // 主题：DSH 是浅色时给 `html` 挂 `bl-light`，画板自己那套暗色 palette 由注入的
    // 样式在浅色下整层换掉（见 src/assets.js）。
    if (data.type === 'theme') {
      var themeRoot = document.documentElement
      if (themeRoot && themeRoot.classList && typeof themeRoot.classList.toggle === 'function') {
        themeRoot.classList.toggle('bl-light', data.mode === 'light')
      }
      // 激活色：DSH 的蓝色色板（面板那边读好 token 一起送过来，明暗各一套）。
      if (data.accent && themeRoot && themeRoot.style && typeof themeRoot.style.setProperty === 'function') {
        themeRoot.style.setProperty('--bl-accent', String(data.accent))
      }
      return
    }
  })

  /**
   * 焦点在画布里时，Esc 要能收起 DSH 的面板。
   *
   * 画板自己多处用 Esc（关线宽浮层 / 取色器、关 Mermaid 弹窗、清空选中），
   * 那些地方会 `preventDefault()`，我们要让它们先吃掉。但「冒泡阶段 + 看
   * defaultPrevented」单独一条不够：
   *
   *   桥脚本注入在 `<head>`，`app.js` 是 `<body>` 末尾那一个；同一目标上的
   *   冒泡监听按**注册顺序**执行，所以轮到我们的时候，画板挂在 `window` 上的
   *   消费者（右键滚轮菜单、取色器）**还没跑**，`defaultPrevented` 仍是 false。
   *
   * 所以初判之后再把最终判断推迟一轮：等这次派发走完，画板已经决定了要不要
   * 吃掉这个 Esc，再决定是否上报。代价是「只清空选中」那一档画板不
   * `preventDefault`，仍会收起面板 —— 这是不改画板源码的前提下能取到的最好的
   * 折中，但至少弹层场景不再误伤（那种误伤会让正在跑的 canvas_* 调用只能等超时）。
   */
  window.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape' || nonce === null) return
    if (event.defaultPrevented) return
    window.setTimeout(function () {
      if (event.defaultPrevented) return
      post({ type: 'escape' })
    }, 0)
  })

  // 画笔开着的时候：在画布上按下就走画笔，画板自己的选择 / 拖动先让开。
  window.addEventListener('pointerdown', brushDown, true)
  window.addEventListener('pointermove', brushMove, true)
  window.addEventListener('pointerup', brushUp, true)
  window.addEventListener('pointercancel', function (event) {
    if (brushPointerId === null || event.pointerId !== brushPointerId) return
    brushCancel()
  }, true)
  // 换工具 / 按 Esc 就退出画笔（字母键是画板的工具快捷键；带修饰键的不管）。
  window.addEventListener('keydown', function (event) {
    if (!brushOn) return
    if (event.ctrlKey || event.metaKey || event.altKey) return
    var key = event.key
    if (key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault()
      setBrush(false)
      return
    }
    if (typeof key === 'string' && /^[a-z]$/i.test(key)) setBrush(false)
  }, true)
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', function (event) {
      if (!brushOn) return
      var target = event.target
      if (!target || typeof target.closest !== 'function') return
      if (target.closest('#blBrushBtn')) return
      if (target.closest('#bar button')) setBrush(false)
    }, true)
  }

  /* ------------------------------------------------------------ 素材库 */

  /**
   * 左侧第二栏本来是画板的「组件库」：基础组件 / 素材 / 模板三组。用户要的是
   * 「素材库」——只留素材，换成自己给的 svg 图标包（Energy Icons，2063 个、12 类），
   * 分类看、能搜、点一下或拖到画布上就能用。
   *
   * 画板源码一个字不改：
   *   - 「组件库」tab、面板标题、搜索框占位在 DOM 上换成「素材库 / 素材」；
   *   - #compBody 整块由桥接管。画板只在 #compBody 为空时才渲染它自己的三组，
   *     桥一上来就放了占位内容，所以它不会再写回来；
   *   - 画板自己的搜索监听还跑（它同时过滤图层树），它在 input 目标上把
   *     #compBody 冲成默认内容之后，桥在 document 冒泡阶段再照当前关键字画回来
   *     —— 冒泡到 document 一定晚于 input 自己的监听，不靠两边谁先注册。
   *
   * 分类 / 搜索走 Host 的 /plugins/boundless/icons（和 canvas_icons 共用一套索引，
   * 中文别名也照常生效）。点素材：有选中的卡片 / 面板就换它们的图标，否则在画布
   * 中心放一张带该图标的新卡片；拖到画布上则在落点放。
   */

  var ASSET_API_PATH = '/plugins/boundless/icons'
  var ASSET_TINT = '#7ea6ff'

  var assetBooted = false
  var assetFailed = false
  var assetLoading = false
  var assetSeq = 0
  var assetTimer = 0
  var assetInflight = ''
  var assetHaveQ = null
  var assetHaveCat = ''
  var assetWantQ = ''
  var assetWantCat = ''
  var assetIcons = []
  var assetCats = []
  var assetCount = 0
  var assetBySlug = {}
  var assetMaskCache = {}
  var assetDrag = null
  var assetDragAt = 0

  function assetEsc(text) {
    return String(text == null ? '' : text).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    })
  }

  function assetBase64(text) {
    try {
      return window.btoa(unescape(encodeURIComponent(text)))
    } catch (error) {
      return ''
    }
  }

  /** 缩略图走 CSS mask：svg 里的 currentColor 涂成黑，颜色交给 CSS 的 color（明暗自适应）。 */
  function assetMaskUrl(icon) {
    var key = icon && icon.slug ? icon.slug : ''
    if (key && assetMaskCache[key]) return assetMaskCache[key]
    var b64 = assetBase64(String(icon && icon.svg || '').split('currentColor').join('#000000'))
    var url = b64 ? 'data:image/svg+xml;base64,' + b64 : ''
    if (key && url) assetMaskCache[key] = url
    return url
  }

  /** 落到画布上的图标是实打实的 data URL（和 CP_ICON_URL 同一条链路），按 accent 上色。 */
  function assetTintedUrl(svg, color) {
    var tint = typeof color === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color.trim())
      ? color.trim() : ASSET_TINT
    var b64 = assetBase64(String(svg || '').split('currentColor').join(tint))
    return b64 ? 'data:image/svg+xml;base64,' + b64 : ''
  }

  function assetCatName(id) {
    for (var i = 0; i < assetCats.length; i++) {
      if (assetCats[i] && assetCats[i].id === id) return assetCats[i].zh || assetCats[i].label || id
    }
    return id || ''
  }

  /** 把节点里所有文字 / placeholder / aria-label 里的「组件库」换成「素材库」。 */
  function assetRenameText(node, from, to) {
    if (!node) return
    if (node.nodeType === 3) {
      if (typeof node.nodeValue === 'string' && node.nodeValue.indexOf(from) !== -1) {
        node.nodeValue = node.nodeValue.split(from).join(to)
      }
      return
    }
    if (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11) return
    if (typeof node.getAttribute === 'function') {
      var labels = ['placeholder', 'aria-label', 'title']
      for (var k = 0; k < labels.length; k++) {
        var value = node.getAttribute(labels[k])
        if (typeof value === 'string' && value.indexOf(from) !== -1) {
          node.setAttribute(labels[k], value.split(from).join(to))
        }
      }
    }
    var kids = node.childNodes
    if (!kids) return
    for (var i = 0; i < kids.length; i++) assetRenameText(kids[i], from, to)
  }

  function assetRenameLabels() {
    if (typeof document.querySelectorAll === 'function') {
      var tabs = document.querySelectorAll('.lp-tab[data-lptab="comp"]')
      for (var i = 0; i < tabs.length; i++) assetRenameText(tabs[i], '组件库', '素材库')
    }
    if (typeof document.querySelector === 'function') {
      var sec = document.querySelector('#lpPaneComp .lp-sec-t')
      if (sec) assetRenameText(sec, '组件库', '素材库')
    }
    var search = document.getElementById ? document.getElementById('lpSearch') : null
    if (search) assetRenameText(search, '搜索图层 / 组件', '搜索图层 / 素材')
  }

  function assetChipHTML(id, label, on) {
    return '<button type="button" class="bl-libCat' + (on ? ' on' : '') + '" role="tab" aria-selected="'
      + (on ? 'true' : 'false') + '" data-bl-cat="' + assetEsc(id) + '">' + assetEsc(label) + '</button>'
  }

  function assetTileHTML(icon) {
    var mask = assetMaskUrl(icon)
    var zh = typeof icon.zh === 'string' ? icon.zh : ''
    var title = (zh ? zh + ' · ' + icon.name : icon.name) + ' · ' + assetCatName(icon.category)
    return '<button type="button" class="bl-libTile" draggable="true" data-bl-slug="' + assetEsc(icon.slug)
      + '" title="' + assetEsc(title) + '"><span class="bl-libIco" style="--bl-ico:url(' + mask
      + ')" aria-hidden="true"></span><span class="bl-libName">' + assetEsc(zh || icon.name) + '</span></button>'
  }

  function assetSectionHTML(title, icons, key) {
    var tiles = ''
    for (var i = 0; i < icons.length; i++) tiles += assetTileHTML(icons[i])
    return '<section class="bl-libSec" data-bl-sec="' + assetEsc(key) + '"><div class="bl-libHead"><span>'
      + assetEsc(title) + '</span><i>' + icons.length + '</i></div><div class="bl-libGrid">' + tiles + '</div></section>'
  }

  /** 画当前这一版：分类 chips + 按分类分的格子；搜索时是一张排好序的结果网格。 */
  function assetRender() {
    var host = document.getElementById ? document.getElementById('compBody') : null
    if (!host) return
    var countEl = document.getElementById ? document.getElementById('compCount') : null
    if (assetHaveQ === null) {
      if (assetFailed) {
        host.innerHTML = '<div class="bl-lib"><div class="bl-libState"><b>素材库没载入</b><span>请确认画板是从插件里打开的，然后再试一次。</span>'
          + '<button type="button" class="bl-libRetry" data-bl-retry="1">重新载入</button></div></div>'
      } else {
        host.innerHTML = '<div class="bl-lib"><div class="bl-libState">正在载入素材…</div></div>'
      }
      if (countEl) countEl.textContent = assetFailed ? '' : '…'
      return
    }

    var html = '<div class="bl-lib"><div class="bl-libCats" role="tablist" aria-label="素材分类">'
      + assetChipHTML('', '全部', assetHaveCat === '')
    for (var c = 0; c < assetCats.length; c++) {
      var cat = assetCats[c]
      if (!cat || !cat.id || !cat.count) continue
      html += assetChipHTML(cat.id, cat.zh || cat.label || cat.id, assetHaveCat === cat.id)
    }
    html += '</div><div class="bl-libList">'

    if (assetHaveCat !== '') {
      if (assetIcons.length) html += assetSectionHTML(assetCatName(assetHaveCat), assetIcons, assetHaveCat)
    } else if (assetHaveQ !== '') {
      if (assetIcons.length) html += assetSectionHTML('搜索结果', assetIcons, 'search')
    } else {
      for (var g = 0; g < assetCats.length; g++) {
        var one = assetCats[g]
        if (!one || !one.count) continue
        var list = []
        for (var n = 0; n < assetIcons.length; n++) {
          if (assetIcons[n] && assetIcons[n].category === one.id) list.push(assetIcons[n])
        }
        if (list.length) html += assetSectionHTML(one.zh || one.label || one.id, list, one.id)
      }
    }
    if (!assetIcons.length) {
      html += '<div class="bl-libEmpty"><b>没有找到匹配的素材</b><span>换个关键词，或者切到别的分类看看</span></div>'
    }
    html += '</div></div>'
    host.innerHTML = html
    if (countEl) countEl.textContent = assetCount + ' 项'
  }

  function assetTouchSearch() {
    var el = document.getElementById ? document.getElementById('lpSearch') : null
    return el && typeof el.value === 'string' ? el.value : ''
  }

  /** 按 want 拉一次数据（同一份 want 在途时不重复拉）。 */
  function assetGo(force) {
    var q = String(assetWantQ || '').replace(/^\s+|\s+$/g, '')
    var cat = String(assetWantCat || '')
    var key = q + '\u0001' + cat
    if (!force && assetLoading && assetInflight === key) return
    if (!force && assetHaveQ === q && assetHaveCat === cat && !assetFailed) { assetRender(); return }
    assetInflight = key
    assetLoading = true
    assetFailed = false
    var seq = ++assetSeq
    if (assetHaveQ === null) assetRender()
    var url = ASSET_API_PATH + '?q=' + encodeURIComponent(q) + '&category=' + encodeURIComponent(cat)
    var request
    try {
      request = window.fetch(url)
    } catch (error) {
      assetLoading = false
      assetFailed = true
      assetRender()
      return
    }
    request.then(function (res) {
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : '?'))
      return res.json()
    }).then(function (data) {
      if (seq !== assetSeq) return
      assetLoading = false
      assetFailed = false
      assetHaveQ = q
      assetHaveCat = cat
      assetCats = Array.isArray(data.categories) ? data.categories : []
      assetCount = Number(data.count) || 0
      assetIcons = Array.isArray(data.icons) ? data.icons : []
      for (var i = 0; i < assetIcons.length; i++) {
        var icon = assetIcons[i]
        if (icon && icon.slug) assetBySlug[icon.slug] = icon
      }
      assetRender()
    }).catch(function () {
      if (seq !== assetSeq) return
      assetLoading = false
      assetFailed = true
      assetRender()
    })
  }

  function assetActivate() {
    assetWantQ = assetTouchSearch()
    if (assetTimer) { window.clearTimeout(assetTimer); assetTimer = 0 }
    assetGo(false)
  }

  function assetPickCategory(cat) {
    if (assetWantCat === cat && assetHaveCat === cat) return
    assetWantCat = cat
    if (assetTimer) { window.clearTimeout(assetTimer); assetTimer = 0 }
    assetGo(true)
  }

  function assetFindIcon(slug) {
    if (slug && assetBySlug[slug]) return assetBySlug[slug]
    for (var i = 0; i < assetIcons.length; i++) {
      if (assetIcons[i] && assetIcons[i].slug === slug) return assetIcons[i]
    }
    return null
  }

  /** 把屏幕坐标换成画布坐标（和画板的 toStage 一样：先把平移减掉再除缩放）。 */
  function assetWorldPoint(clientX, clientY) {
    var vp = document.getElementById ? document.getElementById('viewport') : null
    var stage = document.getElementById ? document.getElementById('stage') : null
    if (!vp || !stage || typeof vp.getBoundingClientRect !== 'function') return null
    var rect = vp.getBoundingClientRect()
    var scale = 1
    var tx = 0
    var ty = 0
    try {
      var transform = window.getComputedStyle(stage).transform
      if (transform && transform !== 'none' && typeof window.DOMMatrix === 'function') {
        var m = new window.DOMMatrix(transform)
        if (m.a) scale = m.a
        tx = m.e || 0
        ty = m.f || 0
      }
    } catch (error) { /* 拿不到变换就当没有缩放 */ }
    return { x: (clientX - rect.left - tx) / scale, y: (clientY - rect.top - ty) / scale }
  }

  function assetViewCenter() {
    var vp = document.getElementById ? document.getElementById('viewport') : null
    if (!vp || typeof vp.getBoundingClientRect !== 'function') return null
    var rect = vp.getBoundingClientRect()
    return assetWorldPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
  }

  function assetCreate(icon, centerX, centerY) {
    var api = archboard || pickArchboard()
    if (!api || typeof api.call !== 'function' || !icon) return
    var url = assetTintedUrl(icon.svg, ASSET_TINT)
    if (!url) return
    try {
      api.call('create', {
        type: 'card',
        x: Math.round(centerX - 195),
        y: Math.round(centerY - 46),
        title: icon.zh || icon.name,
        sub: '',
        icon: url,
      })
    } catch (error) { /* 画布接口抛错不该把这一栏带崩 */ }
  }

  /**
   * 点一张素材：选中的卡片 / 面板就换上这个图标（按各自 accent 上色）；
   * 没选中（或选的是别的类型）就在画布中心放一张带图标的新卡片。
   */
  function assetApply(slug) {
    var icon = assetFindIcon(slug)
    if (!icon) return
    var api = archboard || pickArchboard()
    if (!api || typeof api.call !== 'function') return
    var st = null
    try { st = api.call('state') } catch (error) { st = null }
    var picked = []
    if (st && st.ok !== false && Array.isArray(st.elements) && Array.isArray(st.selection)) {
      for (var i = 0; i < st.elements.length; i++) {
        var el = st.elements[i]
        if (!el || st.selection.indexOf(el.id) === -1) continue
        if (el.type !== 'card' && el.type !== 'panel') continue
        picked.push(el)
      }
    }
    if (picked.length) {
      var groups = {}
      var order = []
      for (var j = 0; j < picked.length; j++) {
        var accent = picked[j].style && typeof picked[j].style.accent === 'string' ? picked[j].style.accent : ASSET_TINT
        var url = assetTintedUrl(icon.svg, accent)
        if (!url) continue
        if (!groups[url]) { groups[url] = []; order.push(url) }
        groups[url].push(picked[j].id)
      }
      for (var k = 0; k < order.length; k++) {
        try { api.call('update', { ids: groups[order[k]], patch: { icon: order[k] } }) } catch (error) { /* 忽略单次失败 */ }
      }
      return
    }
    var center = assetViewCenter()
    if (center) assetCreate(icon, center.x, center.y)
  }

  function assetOnClick(event) {
    var target = event.target
    if (!target || typeof target.closest !== 'function') return
    if (target.closest('.lp-tab[data-lptab="comp"]')) { assetActivate(); return }
    var retry = target.closest('[data-bl-retry]')
    if (retry) { assetGo(true); return }
    var chip = target.closest('.bl-libCat')
    if (chip) { assetPickCategory(chip.getAttribute('data-bl-cat') || ''); return }
    var tile = target.closest('.bl-libTile')
    if (tile) {
      if (Date.now() - assetDragAt < 240) return
      assetApply(tile.getAttribute('data-bl-slug'))
    }
  }

  /** 搜索框：画板自己的监听先跑（它会把 #compBody 冲回默认三组），这里随后画回素材库。 */
  function assetOnInput(event) {
    var el = event.target
    if (!el || el.id !== 'lpSearch') return
    var value = typeof el.value === 'string' ? el.value : ''
    assetWantQ = value
    // 一打字就搜全库：不然在某个分类里搜别的类，只会看到「没有找到」。
    assetWantCat = ''
    if (assetTimer) { window.clearTimeout(assetTimer); assetTimer = 0 }
    if (assetHaveQ !== null && assetHaveQ === value.replace(/^\s+|\s+$/g, '') && assetHaveCat === '') {
      assetRender()
      return
    }
    assetTimer = window.setTimeout(function () { assetTimer = 0; assetGo(false) }, 130)
    if (assetHaveQ !== null) assetRender()
  }

  /** Enter / 空格：拦在画板全局键盘监听前面，不然空格会被它当成「按住平移」吃掉。 */
  function assetOnKeyDown(event) {
    if (event.key !== ' ' && event.key !== 'Enter' && event.key !== 'Spacebar') return
    var target = event.target
    if (!target || typeof target.closest !== 'function') return
    var tile = target.closest('.bl-libTile')
    var chip = target.closest('.bl-libCat')
    var retry = target.closest('[data-bl-retry]')
    if (!tile && !chip && !retry) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (typeof event.stopPropagation === 'function') event.stopPropagation()
    if (tile) assetApply(tile.getAttribute('data-bl-slug'))
    else if (chip) assetPickCategory(chip.getAttribute('data-bl-cat') || '')
    else assetGo(true)
  }

  function assetGhost() {
    return document.getElementById ? document.getElementById('cpGhost') : null
  }

  function assetOnDragStart(event) {
    var target = event.target
    if (!target || typeof target.closest !== 'function') return
    var tile = target.closest('.bl-libTile')
    if (!tile) return
    var slug = tile.getAttribute('data-bl-slug') || ''
    var icon = assetFindIcon(slug)
    assetDrag = { slug: slug }
    assetDragAt = Date.now()
    try {
      event.dataTransfer.effectAllowed = 'copy'
      event.dataTransfer.setData('text/plain', slug)
    } catch (error) { /* 旧浏览器没有 dataTransfer 也不挡路 */ }
    var ghost = assetGhost()
    if (ghost) { ghost.textContent = icon ? (icon.zh || icon.name) : slug; ghost.style.display = 'block' }
  }

  function assetOnDragOver(event) {
    if (!assetDrag) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    try { if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy' } catch (error) { /* 忽略 */ }
    var ghost = assetGhost()
    if (ghost) { ghost.style.left = (event.clientX + 12) + 'px'; ghost.style.top = (event.clientY + 12) + 'px' }
  }

  function assetOnDrop(event) {
    if (!assetDrag) return
    var drag = assetDrag
    assetDrag = null
    var ghost = assetGhost()
    if (ghost) ghost.style.display = 'none'
    var vp = document.getElementById ? document.getElementById('viewport') : null
    var target = event.target
    if (!vp || !target || (typeof vp.contains === 'function' && !vp.contains(target))) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    assetDragAt = Date.now()
    var icon = assetFindIcon(drag.slug)
    var point = assetWorldPoint(event.clientX, event.clientY)
    if (icon && point) assetCreate(icon, point.x, point.y)
  }

  function assetOnDragEnd() {
    assetDrag = null
    assetDragAt = Date.now()
    var ghost = assetGhost()
    if (ghost) ghost.style.display = 'none'
  }

  function bootAssetLibrary() {
    if (assetBooted) return
    if (typeof document.getElementById !== 'function') return
    var host = document.getElementById('compBody')
    if (!host) return
    assetBooted = true
    assetRenameLabels()
    // 先占住 #compBody：画板只在它是空的时候才渲染自己的「基础组件 / 素材 / 模板」。
    if (!host.childElementCount) {
      host.innerHTML = '<div class="bl-lib"><div class="bl-libState">正在载入素材…</div></div>'
    }
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('click', assetOnClick, false)
      document.addEventListener('input', assetOnInput, false)
      document.addEventListener('keydown', assetOnKeyDown, true)
      document.addEventListener('dragstart', assetOnDragStart, false)
      document.addEventListener('dragover', assetOnDragOver, false)
      document.addEventListener('drop', assetOnDrop, false)
      document.addEventListener('dragend', assetOnDragEnd, false)
    }
    assetWantQ = assetTouchSearch()
  }

  // 画板脚本是自己 `<script>` 加载的，理论上到这里 window.archboard 已经有了；
  // 万一没有（加载失败 / 顺序变了），轮询等一会儿比直接报错好。
  waitForArchboard(Date.now() + 15_000)
  whenBody(bootLayers)
  whenBody(bootSelection)
  whenBody(relabelAll)
  whenBody(bootAssetLibrary)
  whenBody(function () { watchLateInit(Date.now() + 10_000) })
})()

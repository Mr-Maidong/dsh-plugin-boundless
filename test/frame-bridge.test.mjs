/**
 * 画板页里的桥（src/client/frame-bridge.js）：在 iframe 那一侧到底做了什么。
 *
 * 这段脚本是「Agent 能不能改画布」的关键：它注入在画板页面里，靠
 * `window.archboard.call` 执行动作。用一个极小的 window 替身把它跑起来，
 * 验四件事：握手、同步动作回执、Promise 动作回执、坏参数与 Esc 转发。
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
const NONCE = 'n-test'

/**
 * 造一个够用的 window：记录 postMessage、能挂 document.head 上的 style。
 * `layersOpen: true` 才会造一个 document.body —— 画板自己会在开画板时给它挂上
 * `layers-open`；不造 body 的用例保持原样（bridge 碰不到 body 就当没有）。
 */
function makeWindow({ archboard, layersOpen = null, labels = null, elements = null } = {}) {
  const listeners = new Map()
  const outbound = []
  const styles = []
  const vars = []
  const classes = []
  const created = []
  const bodyClasses = new Set(layersOpen === true ? ['layers-open'] : [])
  const observers = []
  const svgCreated = []
  const win = {
    location: { origin: ORIGIN, href: `${ORIGIN}/plugins/boundless/app/` },
    setTimeout,
    clearTimeout,
    archboard,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    // 画板 init 变晚之后，桥靠它来守 body class 的变化 —— 这里给一个能手动触发的替身。
    MutationObserver: function (callback) {
      observers.push(callback)
      this.observe = () => {}
      this.disconnect = () => {}
    },
    removeEventListener(type, handler) {
      const list = listeners.get(type)
      if (list) list.splice(list.indexOf(handler), 1)
    },
    document: {
      head: { appendChild: (node) => styles.push(node) },
      documentElement: {
        appendChild: (node) => styles.push(node),
        style: { setProperty: (name, value) => vars.push([name, value]) },
        classList: { toggle: (name, on) => classes.push([name, on]) },
      },
      // 桥会往画板顶栏里塞一颗按钮：造出来的节点要能挂监听、能被「点一下」。
      createElement: () => {
        const own = new Map()
        const node = {
          style: {},
          textContent: '',
          attributes: {},
          setAttribute(name, value) {
            node.attributes[name] = value
          },
          addEventListener(type, handler) {
            own.set(type, handler)
          },
          click() {
            const handler = own.get('click')
            if (handler) handler({ type: 'click' })
          },
        }
        created.push(node)
        return node
      },
      getElementById: () => null,
      createElementNS: (namespace, tag) => {
        const node = {
          tagName: tag,
          attributes: {},
          children: [],
          parentNode: null,
          setAttribute(name, value) { node.attributes[name] = value },
          appendChild(child) { child.parentNode = node; node.children.push(child); return child },
          removeChild(child) {
            const index = node.children.indexOf(child)
            if (index >= 0) node.children.splice(index, 1)
            child.parentNode = null
            return child
          },
        }
        svgCreated.push(node)
        return node
      },
    },
  }
  // 画笔要用到的那些节点（stage / viewport）：给了才查得到。
  if (elements) win.document.getElementById = (id) => elements[id] ?? null
  if (labels) win.document.querySelector = (selector) => labels[selector] ?? null
  if (layersOpen !== null) {
    win.document.body = {
      classList: {
        contains: (name) => bodyClasses.has(name),
        add: (name) => bodyClasses.add(name),
        remove: (name) => bodyClasses.delete(name),
        toggle: (name, on) => (on ? bodyClasses.add(name) : bodyClasses.delete(name)),
      },
    }
  }
  win.parent = { postMessage: (message, targetOrigin) => outbound.push({ message, targetOrigin }) }
  return {
    win,
    outbound,
    styles,
    vars,
    classes,
    bodyClasses,
    created,
    svgCreated,
    mutate: () => observers.forEach((callback) => callback()),
    dispatch(type, event) {
      for (const handler of listeners.get(type) ?? []) handler(event)
    },
  }
}

function load(source, win) {
  const context = vm.createContext({
    window: win,
    document: win.document,
    MutationObserver: win.MutationObserver,
    Date, Object, String, JSON, console,
  })
  context.window = win
  vm.runInContext(source, context)
}

/** 给 window 补一个 __fire：把监听表暴露出来，测试才推得动。 */
function wire(win) {
  const listeners = new Map()
  win.__listeners = listeners
  win.__fire = (type, event) => {
    for (const handler of listeners.get(type) ?? []) handler(event)
  }
  const collect = win.addEventListener
  win.addEventListener = (type, handler) => {
    if (!listeners.has(type)) listeners.set(type, [])
    listeners.get(type).push(handler)
    collect(type, handler)
  }
}

test('bridge: 挂上就报 ready', () => {
  const { win, outbound } = makeWindow({ archboard: { call: () => ({ ok: true }) } })
  wire(win)
  load(SOURCE, win)
  assert.equal(outbound.length, 1)
  assert.equal(outbound[0].message.type, 'ready')
  assert.equal(outbound[0].message.channel, 'boundless')
})

test('bridge: 握手后才认消息，nonce 不对就不理', () => {
  const calls = []
  const { win, outbound } = makeWindow({ archboard: { call: (tool, args) => (calls.push([tool, args]), { ok: true }) } })
  wire(win)
  load(SOURCE, win)

  // 握手（父页面第一次说话，nonce 由它给）。
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })
  assert.equal(calls.length, 0)

  // nonce 不对：不该执行。
  win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'call', nonce: 'other', callId: 'x', tool: 'state' },
  })
  assert.equal(calls.length, 0)
  assert.equal(outbound.filter((m) => m.message.type === 'result').length, 0)

  // nonce 对：执行并回执。
  win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'call', nonce: NONCE, callId: 'c1', tool: 'create', args: { type: 'card' } },
  })
  assert.deepEqual(calls, [['create', { type: 'card' }]])
  const result = outbound.find((m) => m.message.type === 'result')
  assert.equal(result.message.callId, 'c1')
  assert.equal(result.message.ok, true)
  assert.deepEqual(result.message.result, { ok: true })
})

test('bridge: 同步返回的失败照样回执为 ok:true（画板自己的 ok:false 在 result 里）', () => {
  const { win, outbound } = makeWindow({ archboard: { call: () => ({ ok: false, error: { code: 'bad_args' } }) } })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })
  win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'call', nonce: NONCE, callId: 'c2', tool: 'create', args: {} },
  })
  const result = outbound.find((m) => m.message.type === 'result' && m.message.callId === 'c2')
  assert.equal(result.message.ok, true)
  assert.deepEqual(result.message.result, { ok: false, error: { code: 'bad_args' } })
})

test('bridge: exportPNG 这种 Promise 动作也会等到结果', async () => {
  const { win, outbound } = makeWindow({
    archboard: { call: () => Promise.resolve({ ok: true, dataURL: 'data:image/png;base64,AA==' }) },
  })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })
  win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'call', nonce: NONCE, callId: 'c3', tool: 'exportPNG', args: { scale: 2 } },
  })
  await new Promise((resolve) => setTimeout(resolve, 5))
  const result = outbound.find((m) => m.message.type === 'result' && m.message.callId === 'c3')
  assert.equal(result.message.ok, true)
  assert.match(result.message.result.dataURL, /^data:image\/png/)
})

test('bridge: 抛异常与递归 call 都变成可读的回执', () => {
  const { win, outbound } = makeWindow({ archboard: { call: () => { throw new Error('画板内部炸了') } } })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })
  win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'call', nonce: NONCE, callId: 'c4', tool: 'boom', args: {} },
  })
  const failure = outbound.find((m) => m.message.type === 'result' && m.message.callId === 'c4')
  assert.equal(failure.message.ok, false)
  assert.equal(failure.message.error.code, 'exception')
  assert.match(failure.message.error.message, /画板内部炸了/)

  win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'call', nonce: NONCE, callId: 'c5', tool: 'call', args: {} },
  })
  const recursive = outbound.find((m) => m.message.type === 'result' && m.message.callId === 'c5')
  assert.equal(recursive.message.error.code, 'bad_tool')
})

test('bridge: headWidth 写成 --bl-head-w，坏值不碰它', () => {
  const { win, vars } = makeWindow({ archboard: { call: () => ({ ok: true }) } })
  wire(win)
  load(SOURCE, win)

  const send = (width) => win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'headWidth', nonce: NONCE, width },
  })

  send(320)
  assert.deepEqual(vars, [], '握手之前不认带 nonce 的消息')

  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })
  send(320)
  assert.deepEqual(vars, [['--bl-head-w', '320px']])

  send(0)
  send('abc')
  send(undefined)
  assert.deepEqual(vars, [['--bl-head-w', '320px']], '没有宽度可言的输入不该去动画板那行')

  send(9999)
  assert.equal(vars[1][1], '640px', '宽到离谱就夹住：面板再宽也不能把画板的工具栏挤出屏幕')
})

/** 造几个够用的 DOM 节点：只带 relabel 那趟需要的东西。 */
function textNode(value) {
  return { nodeType: 3, nodeValue: value }
}
function element(attrs, ...childNodes) {
  return {
    nodeType: 1,
    childNodes,
    attrs,
    getAttribute: (name) => attrs[name] ?? null,
    setAttribute: (name, value) => { attrs[name] = value },
  }
}

test('bridge: 界面上的 ⌘ 标签换成 Ctrl+（组合键本身 Ctrl 一直按得出来）', () => {
  // 画板把提示文案放在 title 里；它自己的气泡首悬停会把 title 搬进 data-tip 再显示，
  // 所以两处都得改。
  const hint = element({ title: '⌘\\ 图层栏', 'data-tip': '⌘D 复制' }, textNode('缩放'), textNode('⌘K'))
  // 给一个 body：真页面里这趟是等 DOM 就绪才跑的，body 在就等于「已经就绪」。
  const { win } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: false, labels: { '#hint': hint } })
  wire(win)
  load(SOURCE, win)
  assert.equal(hint.getAttribute('title'), 'Ctrl+\\ 图层栏')
  assert.equal(hint.getAttribute('data-tip'), 'Ctrl+D 复制')
  assert.equal(hint.childNodes[0].nodeValue, '缩放', '不带 ⌘ 的字原样留着')
  assert.equal(hint.childNodes[1].nodeValue, 'Ctrl+K')
})

test('bridge: 快捷键标签只走那几个容器，不碰画布与检查器', () => {
  const canvas = element({ title: '⌘' }, textNode('⌘ 是用户自己画的字'))
  const { win } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: false, labels: { '#viewport': canvas, '#hint': element({}) } })
  wire(win)
  load(SOURCE, win)
  assert.equal(canvas.getAttribute('title'), '⌘', '画布内容里的 ⌘ 不该被改写')
  assert.equal(canvas.childNodes[0].nodeValue, '⌘ 是用户自己画的字')
  assert.match(SOURCE, /LABEL_HOSTS = \['#bar', '#hint', '#layers', '#toastHost'\]/)
})

test('bridge: 顶栏晚到（画板 await IndexedDB 之后才搭）时，⌘ 标签也补换成 Ctrl+', async () => {
  const barTip = element({ 'data-tip': '卡片 (C · ⌘3)' }, textNode('⌘G 分组'))
  const bar = element({}, barTip)
  const labels = {}   // 一开始顶栏还不存在（真页面上整条顶栏是一次 mount 出来的）
  const appended = []
  const { win } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: false, labels })
  wire(win)
  load(SOURCE, win)
  assert.equal(barTip.getAttribute('data-tip'), '卡片 (C · ⌘3)', '顶栏还没出现时当然没改到')

  // 画板 init 完把顶栏挂出来了。
  labels['#bar'] = bar
  labels['#bar .group.right'] = { appendChild: (node) => appended.push(node) }
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(barTip.getAttribute('data-tip'), '卡片 (C · Ctrl+3)', '补做的这一趟要把顶栏的 ⌘ 换掉')
  assert.equal(barTip.childNodes[0].nodeValue, 'Ctrl+G 分组')
  assert.equal(appended.length, 1, '同一趟里导出按钮也补上了')
})

test('bridge: theme 消息按 DSH 的明暗切 html 上的 bl-light', () => {
  const { win, classes, vars } = makeWindow({ archboard: { call: () => ({ ok: true }) } })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })

  const send = (mode, accent) => win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'theme', nonce: NONCE, mode, accent },
  })
  send('light', '#2563eb')
  assert.deepEqual(vars.at(-1), ['--bl-accent', '#2563eb'], '激活蓝（浅色一套）要写进画板的根变量')
  send('dark', '#60a5fa')
  assert.deepEqual(vars.at(-1), ['--bl-accent', '#60a5fa'], '深色换回 blue-400')
  send('system')
  assert.deepEqual(classes.slice(-2), [['bl-light', false], ['bl-light', false]],
    '只有明确的 light 才挂上，其它一律当深色（画板自己的默认）')
  assert.deepEqual(vars.at(-1), ['--bl-accent', '#60a5fa'], '没带 accent 的消息不动它')
})

test('bridge: 图层栏默认隐藏（画板自己开机就把它打开）', () => {
  const { win, bodyClasses } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: true })
  wire(win)
  load(SOURCE, win)
  assert.equal(
    bodyClasses.has('layers-open'),
    false,
    '画板 bindChrome 里那句 layers-open 要在 DOM 就绪后被摘掉 —— 用户要的是默认隐藏',
  )
})

test('bridge: 画板晚到（IndexedDB 之后才 init）也照样默认隐藏图层栏', () => {
  // app.js 的 boot() 现在要先 await loadStored()，bindChrome() 可能晚于 DOMContentLoaded
  // 才跑 —— 只摘一次会落空，用户看到的就是侧栏默认开着。
  const { win, bodyClasses, mutate } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: false })
  wire(win)
  load(SOURCE, win)
  assert.equal(bodyClasses.has('layers-open'), false)

  bodyClasses.add('layers-open')       // 画板晚到的 bindChrome()
  mutate()                              // body class 变了
  assert.equal(bodyClasses.has('layers-open'), false, '后挂上的 layers-open 也要摘掉')

  // 只摘这一次：之后用户自己按 ⌘\（同一个 class）要能正常打开。
  bodyClasses.add('layers-open')
  mutate()
  assert.equal(bodyClasses.has('layers-open'), true, '摘过一次之后不再插手用户的开关')
})

test('bridge: layers 消息按开合切 body 上的 class（画板自己的 ⌘\\ 用的是同一个）', () => {
  const { win, bodyClasses } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: false })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })

  const send = (open) => win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'layers', nonce: NONCE, open },
  })
  send(true)
  assert.equal(bodyClasses.has('layers-open'), true)
  send(false)
  assert.equal(bodyClasses.has('layers-open'), false)
  send(undefined)
  assert.equal(bodyClasses.has('layers-open'), false, '只有明确的 true 才算打开')
})

test('bridge: 握手时把图层栏的现状报给面板', () => {
  const { win, outbound } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: true })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })
  const reports = outbound.map((entry) => entry.message).filter((message) => message.type === 'layers')
  assert.ok(reports.length >= 1, '握手后要有一次图层栏现状上报')
  assert.equal(reports[reports.length - 1].open, false, '开机自开已被摘掉，报的就是「收起」')
})

test('bridge: inspector 消息按开合挂/摘 html 上的 class', () => {
  const { win, classes } = makeWindow({ archboard: { call: () => ({ ok: true }) } })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })

  const send = (open) => win.__fire('message', {
    origin: ORIGIN, source: win.parent,
    data: { channel: 'boundless', type: 'inspector', nonce: NONCE, open },
  })
  send(true)
  send(false)
  send('yes')
  send(undefined)
  assert.deepEqual(
    classes,
    [['bl-insp-open', true], ['bl-insp-open', false], ['bl-insp-open', false], ['bl-insp-open', false]],
    '只有明确的 true 才算打开，其余一律当收起',
  )
})

test('bridge: 隐藏 AI 坞的样式不由桥注入（Host 在发 HTML 时就拼好了）', () => {
  const { win, styles } = makeWindow({ archboard: { call: () => ({ ok: true }) } })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'patch', nonce: NONCE, css: '#aiDock{display:none}' } })
  assert.equal(styles.length, 0, '桥不该再自己注入样式')
})

/**
 * 画板自己在多处消费 Esc（关线宽浮层 / 取色器 / Mermaid 弹窗、清空选中）。
 * 桥必须让它们先吃掉；但「看 defaultPrevented」这一条单独立不住：
 * 桥注入在 `<head>`、`app.js` 是 `<body>` 末尾那个脚本，同一个 window 上的冒泡
 * 监听按注册顺序跑 —— 轮到桥的时候，画板挂在 window 上的消费者还没执行。
 * 所以桥要等这一轮派发结束再看一眼。
 */
test('bridge: Esc 的最终判断推迟到派发结束（画板有后注册的消费者）', async () => {
  const { win, outbound } = makeWindow({ archboard: { call: () => ({ ok: true }) } })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })

  // 扮演画板：注册得比桥晚，在冒泡阶段末尾才决定吃掉这个 Esc。
  win.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') event.defaultPrevented = true
  })

  win.__fire('keydown', { key: 'Escape', defaultPrevented: false })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(outbound.filter((m) => m.message.type === 'escape').length, 0,
    '画板后置消费的 Esc 不该再收起面板')
})

test('bridge: 画板没消费的 Esc 才上报，而且不在派发中途就发', async () => {
  const { win, outbound } = makeWindow({ archboard: { call: () => ({ ok: true }) } })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })

  const escapes = () => outbound.filter((m) => m.message.type === 'escape').length
  win.__fire('keydown', { key: 'Escape', defaultPrevented: false })
  assert.equal(escapes(), 0, '要等画板先表态，不能在派发中途就上报')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(escapes(), 1)

  win.__fire('keydown', { key: 'Escape', defaultPrevented: true })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(escapes(), 1, '已经画板处理过的 Esc 不该上报')

  win.__fire('keydown', { key: 'a', defaultPrevented: false })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(escapes(), 1, '别的键不该上报')
})

test('bridge: 画板接口还没挂上时会一直等，挂上后补报 ready', async () => {
  const { win, outbound } = makeWindow({ archboard: null })
  wire(win)
  load(SOURCE, win)
  assert.equal(outbound.length, 0)
  win.archboard = { call: () => ({ ok: true }) }
  await new Promise((resolve) => setTimeout(resolve, 160))
  assert.equal(outbound.filter((m) => m.message.type === 'ready').length, 1)
})

test('bridge: 把「导出 PNG」放进画板顶栏最右侧那一组，点了转给面板', async () => {
  const appended = []
  const host = { appendChild: (node) => appended.push(node) }
  const { win, outbound } = makeWindow({
    archboard: { call: () => ({ ok: true }) },
    layersOpen: false,
    labels: { '#bar .group.right': host },
  })
  wire(win)
  load(SOURCE, win)
  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })

  assert.equal(appended.length, 1, '顶栏右侧那一组末尾要多一颗导出按钮')
  const button = appended[0]
  assert.equal(button.id, 'blExportBtn')
  assert.equal(button.type, 'button')
  assert.equal(button.attributes['data-tip'], '导出 PNG', '气泡文案交给画板自己的 data-tip 机制')
  assert.equal(button.attributes['aria-label'], '导出 PNG')
  assert.match(button.innerHTML, /^<svg class="i"/, '用和画板顶栏同一套的图标记号')

  // 真正落盘的流程在面板那边（和 canvas_export 同一个实现），这里只转发。
  button.click()
  const sent = outbound.map((m) => m.message).filter((m) => m.type === 'export')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].channel, 'boundless')
  assert.equal(sent[0].nonce, NONCE)
})

test('bridge: 顶栏晚到（画板 await IndexedDB 之后才搭）也会补上导出按钮', async () => {
  const appended = []
  const host = { appendChild: (node) => appended.push(node) }
  const labels = {}
  const { win } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: false, labels })
  wire(win)
  load(SOURCE, win)
  assert.equal(appended.length, 0, '画板还没搭顶栏时插不进去')

  labels['#bar .group.right'] = host
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(appended.length, 1, '顶栏一出现就补上')
  assert.equal(appended[0].id, 'blExportBtn')
})

test('bridge: 操作工具那一组末尾多一颗画笔，点一下进入 / 再点退出', () => {
  const appended = []
  const labels = {
    '#bar .group.right': { appendChild: () => {} },
    '#bar button[data-tool="canvas"]': { parentElement: { appendChild: (node) => appended.push(node) } },
  }
  const { win, classes } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: false, labels })
  wire(win)
  load(SOURCE, win)

  const brush = appended.find((node) => node.id === 'blBrushBtn')
  assert.ok(brush, '画笔键要插进操作工具那一组')
  assert.match(brush.innerHTML, /^<svg class="i"/, '和画板顶栏一套图标记号')
  assert.match(brush.attributes['data-tip'], /画笔/, '气泡文案交给画板自己的 data-tip')

  brush.click()
  assert.ok(classes.some(([name, on]) => name === 'bl-brush' && on === true), '点一下挂上 html.bl-brush')
  brush.click()
  assert.deepEqual(classes.at(-1), ['bl-brush', false], '再点一下退出画笔')
})

test('bridge: 画笔——在画布上按住拖一笔，松手落成画板里的一张内联 SVG 图片', () => {
  const calls = []
  const archboard = {
    call: (tool, args) => {
      calls.push([tool, args])
      return tool === 'create' ? { ok: true, id: 'i1' } : { ok: true }
    },
  }
  // 画布：stage 在屏幕上是 800px 宽、offsetWidth 1600 → 缩放 0.5；左上角在 (100, 50)。
  const stage = {
    children: [],
    offsetWidth: 1600,
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 450 }),
    appendChild(child) { child.parentNode = stage; stage.children.push(child); return child },
  }
  const viewport = { contains: () => true }
  const appended = []
  const labels = {
    '#bar .group.right': { appendChild: () => {} },
    '#bar button[data-tool="canvas"]': { parentElement: { appendChild: (node) => appended.push(node) } },
  }
  const { win, svgCreated } = makeWindow({ archboard, layersOpen: false, labels, elements: { stage, viewport } })
  wire(win)
  load(SOURCE, win)
  const brush = appended.find((node) => node.id === 'blBrushBtn')
  assert.ok(brush, '先要有画笔键')

  const pointer = (clientX, clientY) => ({
    pointerId: 7, button: 0, clientX, clientY, target: { tagName: 'DIV' },
    stopped: false,
    stopImmediatePropagation() { this.stopped = true },
    preventDefault() {},
  })

  // 画笔没开的时候，按下不该被截走，也不该画出东西。
  const warmup = pointer(300, 100)
  win.__fire('pointerdown', warmup)
  assert.equal(warmup.stopped, false, '没开画笔时不跟画板抢事件')
  assert.equal(calls.length, 0)

  brush.click()
  const down = pointer(300, 100)   // → stage 局部坐标 (400, 100)
  win.__fire('pointerdown', down)
  assert.equal(down.stopped, true, '开了画笔：这一下按下归画笔，画板不再当成选择 / 拖动')
  const layer = stage.children.find((node) => node.attributes.id === 'blBrushLayer')
  assert.ok(layer, '预览层挂在 #stage 里（跟着平移 / 缩放）')
  win.__fire('pointermove', pointer(320, 110))   // → (440, 120)
  win.__fire('pointermove', pointer(340, 130))   // → (480, 160)
  assert.equal(layer.children.length, 1, '画的时候只有预览那条 path')
  assert.match(layer.children[0].attributes.d, /^M400 100Q/, '预览用当前这一笔的 path 跟着走')
  win.__fire('pointerup', pointer(340, 130))

  assert.equal(layer.children.length, 0, '松手后预览擦掉，换成真正的元素')
  assert.equal(calls.length, 2, '一次 create + 一次清选中')
  const [tool, args] = calls[0]
  assert.equal(tool, 'create')
  assert.equal(args.type, 'image', '画板里的内容元素：能选中 / 移除 / 存档 / 导出')
  assert.equal(args.fit, 'fill')
  assert.ok(args.src.startsWith('data:image/svg+xml;charset=utf-8,'), '内联 SVG 的 data URL')
  const svg = decodeURIComponent(args.src.slice('data:image/svg+xml;charset=utf-8,'.length))
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="\d+" viewBox="/)
  assert.match(svg, /<path d="M400 100Q440 120 460 140L480 160"[^>]*fill="none"[^>]*stroke="#60a5fa"/)
  assert.match(svg, /stroke-width="2\.6"[^>]*stroke-linecap="round"/)
  // 外接框：x 400..480、y 100..160，加上线宽余量；落在 (397.7, 97.7) 附近。
  assert.ok(args.x <= 400 && args.x > 396, `x 要盖住起笔点：${args.x}`)
  assert.ok(args.y <= 100 && args.y > 96, `y 要盖住起笔点：${args.y}`)
  assert.ok(args.x + args.w >= 480 && args.y + args.h >= 160, '外接框要盖住整笔')
  assert.equal(calls[1][0], 'select')
  assert.deepEqual(Array.from(calls[1][1].ids), [], '新元素默认被选中，要放开（不然每笔多一圈选择框）')
  assert.ok(svgCreated.length >= 2, '预览用的是 SVG 节点')

  // 退出画笔后，画板恢复自己的选择 / 拖动。
  brush.click()
  const after = pointer(300, 100)
  win.__fire('pointerdown', after)
  assert.equal(after.stopped, false)
})

/* ---------------------------------------------------- 选中态 → 自动开合属性面板 */

test('bridge: 选中态从 DOM 读（.el.selected / .arrow-line.sel），变了才报 selection', () => {
  const { win, outbound, mutate } = makeWindow({ archboard: { call: () => ({ ok: true }) }, layersOpen: false })
  wire(win)
  let selectedEls = []
  let selectedArrows = []
  win.document.querySelectorAll = (selector) => {
    if (selector.includes('.el.selected')) return selectedEls
    if (selector.includes('.arrow-line.sel')) return selectedArrows
    return []
  }
  load(SOURCE, win)

  const selections = () => outbound.map((entry) => entry.message).filter((message) => message.type === 'selection')
  assert.equal(selections().length, 1, '开机先报一次空选区')
  assert.equal(selections()[0].count, 0)

  win.__fire('message', { origin: ORIGIN, source: win.parent, data: { channel: 'boundless', type: 'handshake', nonce: NONCE } })
  assert.ok(selections().length >= 2, '握手时补报一次选区现状')
  assert.equal(selections().at(-1).count, 0)

  // 点中一张卡片：画板的 syncSelection() 给节点挂 .el.selected
  selectedEls = [{ dataset: { id: 'c1' } }]
  mutate()
  assert.deepEqual(Array.from(selections().at(-1).ids), ['c1'])
  assert.equal(selections().at(-1).nonce, NONCE, '握手之后带 nonce，面板才认')

  // 多选 + 选中的连线（data-arrow）也算
  selectedEls = [{ dataset: { id: 'c1' } }, { dataset: { id: 'c2' } }]
  selectedArrows = [{ getAttribute: (name) => (name === 'data-arrow' ? 'a1' : null) }]
  mutate()
  assert.deepEqual(Array.from(selections().at(-1).ids), ['c1', 'c2', 'a1'])

  // 别的 class 变了（比如悬停、图层栏）但选区没变：不重复报
  const before = selections().length
  mutate()
  assert.equal(selections().length, before, '选区没变就不刷屏')

  // 取消选中 → 报空选区，面板据此自动隐藏
  selectedEls = []
  selectedArrows = []
  mutate()
  assert.equal(selections().at(-1).count, 0)
  assert.deepEqual(Array.from(selections().at(-1).ids), [])
})

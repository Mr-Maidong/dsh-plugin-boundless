/**
 * 浏览器侧的接线：client.js 到底注册了什么、点下去渲染出什么。
 *
 * 环境是假的：一个够用的 `window`/`document` 替身 + 一个会「跑 effect、记账」
 * 的 React 替身。它证明不了像素，但能证明这一层最容易犯的错没有犯：
 *   - ModuleLoader 的 id 与包名一致（否则客户端插件根本加载不到）；
 *   - 两个 slot 注册在预期的位置与顺序上；
 *   - 页头芯片点一下 → store 翻成 open → 浮窗渲染出 iframe，
 *     iframe 的地址指到插件自己的资源路由；
 *   - 面板从模块里拿得到 locale 字典。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = await readFile(path.join(root, 'client.js'), 'utf8')
const PKG = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
// 面板与桥是一对，样式注入这类「两边都别做」的约束得同时看着两份源码。
const CLIENT_SOURCE = SOURCE
const FRAME_BRIDGE_SOURCE = await readFile(path.join(root, 'src/client/frame-bridge.js'), 'utf8')

/* --------------------------------------------------------------- React 替身 */

/** 极简 React：不用真 React 也能把组件跑一遍、把元素树记下来。
 *
 * 按 key 维护「实例」：同一块画布反复 render 时 hook 状态与 effect cleanup
 * 都留在同一个实例里 —— 这一点很重要，`CanvasSheet` 的连接就建在 effect 上，
 * 每渲染一次就重建一条连接的话，测出来的行为跟真页面不是一回事。
 */
function makeReact() {
  const instances = new Map()
  let current = null
  let cursor = 0
  let pendingEffects = []

  function instanceFor(key) {
    let instance = instances.get(key)
    if (!instance) {
      instance = { states: [], effects: [], mounted: false, scheduled: false }
      instances.set(key, instance)
    }
    return instance
  }

  function schedule(instance) {
    if (instance.scheduled) return
    instance.scheduled = true
    queueMicrotask(() => {
      instance.scheduled = false
      if (current !== null) render(current.component, current.props, current.key)
    })
  }

  const React = {
    createElement(type, props, ...children) {
      const element = {
        type,
        props: props ?? {},
        /** iframe 专用：面板往里发过的消息（测试用来替画板回话）。 */
        posted: [],
        children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
      }
      // host 元素（字符串 type）：给一个假的 DOM 节点，好在渲染后填 ref，
      // 也让 `iframe` / `div` 这些在测试里能像真节点一样被找到。
      if (typeof type === 'string') {
        const attrs = {}
        const node = {
          tagName: type.toUpperCase(),
          attributes: attrs,
          style: {},
          dataset: {},
          children: [],
          setAttribute(name, value) { attrs[name] = value },
          getAttribute(name) { return attrs[name] },
          appendChild(child) { this.children.push(child); return child },
          removeChild() {},
          remove() {},
          click() { this.clicked = (this.clicked ?? 0) + 1 },
          getBoundingClientRect: () => ({ left: 400, top: 96, right: 428, bottom: 124, width: 28, height: 28 }),
          contains: () => false,
          closest: () => null,
        }
        element.node = node
        if (type === 'iframe') {
          node.contentWindow = { postMessage: (message) => { element.posted.push(message) } }
        }
      }
      return element
    },
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const index = cursor++
      const instance = current.instance
      const { states } = instance
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      const set = (next) => {
        states[index] = typeof next === 'function' ? next(states[index]) : next
        if (instance.mounted) schedule(instance)
      }
      return [states[index], set]
    },
    useRef(initial) {
      const index = cursor++
      const { states } = current.instance
      if (!(index in states)) states[index] = { current: initial }
      return states[index]
    },
    useCallback(fn) {
      cursor++
      return fn
    },
    useEffect(fn) {
      const index = cursor++
      pendingEffects.push({ index, fn })
    },
    useLayoutEffect(fn) {
      const index = cursor++
      pendingEffects.push({ index, fn })
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const index = cursor++
      const instance = current.instance
      const { states } = instance
      if (!(index in states)) states[index] = { value: getSnapshot(), unsubscribe: null }
      const slot = states[index]
      slot.value = getSnapshot()
      if (slot.unsubscribe === null) {
        const listener = () => {
          slot.value = getSnapshot()
          if (instance.mounted) schedule(instance)
        }
        slot.unsubscribe = subscribe(listener)
      }
      return slot.value
    },
  }

  /** 把 host 元素的 ref 填上它的假 DOM 节点（真 React 也这么干）。 */
  function attachRefs(tree) {
    if (!tree || typeof tree !== 'object') return
    if (tree.node && tree.props?.ref && typeof tree.props.ref === 'object') {
      tree.props.ref.current = tree.node
    }
    for (const child of tree.children ?? []) attachRefs(child)
  }

  /** 渲染一次组件；`key` 决定共享哪份 hook 状态。 */
  function render(Component, props, key = Component.name || 'component') {
    const instance = instanceFor(key)
    const previous = current
    current = { component: Component, props, key, instance }
    cursor = 0
    pendingEffects = []
    let tree
    try {
      tree = Component(props)
    } finally {
      current = previous
    }
    attachRefs(tree)
    const cleanups = []
    for (const { index, fn } of pendingEffects) {
      const old = instance.effects[index]
      if (typeof old === 'function') old()
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push({ index, cleanup })
    }
    for (const { index, cleanup } of cleanups) instance.effects[index] = cleanup
    instance.mounted = true
    return tree
  }

  /** 卸载：把挂着的 effect cleanup 跑一遍（真 React 卸载时也这样）。 */
  function unmount(key) {
    const targets = key ? [instances.get(key)] : [...instances.values()]
    for (const target of targets) {
      if (!target) continue
      target.mounted = false
      for (const cleanup of target.effects) {
        if (typeof cleanup === 'function') cleanup()
      }
      target.effects = []
      target.states = []
    }
  }

  return { React, render, unmount, drain() {}, reset() { instances.clear() } }
}

/* ------------------------------------------------------------- window 替身 */

function makeDom() {
  const documentListeners = new Map()
  const windowListeners = new Map()
  const headChildren = []
  const elements = []

  const document = {
    head: { appendChild: (node) => headChildren.push(node), removeChild: () => {} },
    body: { appendChild: () => {}, removeChild: () => {} },
    createElement(tag) {
      const node = {
        tagName: String(tag).toUpperCase(),
        style: {},
        dataset: {},
        attributes: {},
        children: [],
        setAttribute(name, value) { this.attributes[name] = value },
        getAttribute(name) { return this.attributes[name] },
        removeAttribute(name) { delete this.attributes[name] },
        appendChild(child) { this.children.push(child); return child },
        removeChild() {},
        click() { this.clicked = (this.clicked ?? 0) + 1 },
        remove() {},
        contains: () => false,
        closest: () => null,
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 28, bottom: 28, width: 28, height: 28 }),
      }
      elements.push(node)
      return node
    },
    addEventListener(type, handler) {
      if (!documentListeners.has(type)) documentListeners.set(type, [])
      documentListeners.get(type).push(handler)
    },
    removeEventListener(type, handler) {
      const list = documentListeners.get(type)
      if (list) list.splice(list.indexOf(handler), 1)
    },
    querySelector: () => null,
    fire(type, event) {
      for (const handler of documentListeners.get(type) ?? []) handler(event)
    },
  }

  const window = {
    location: { origin: 'http://127.0.0.1:63269', href: 'http://127.0.0.1:63269/' },
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: true }),
    /** 测试用：任何 iframe / window.postMessage 都记到这里。 */
    __posts: [],
    addEventListener(type, handler) {
      if (!windowListeners.has(type)) windowListeners.set(type, [])
      windowListeners.get(type).push(handler)
    },
    removeEventListener(type, handler) {
      const list = windowListeners.get(type)
      if (list) list.splice(list.indexOf(handler), 1)
    },
    /** 测试用：把一条事件推给页面上的监听者（模拟 iframe 回话）。 */
    __fire(type, event) {
      for (const handler of windowListeners.get(type) ?? []) handler(event)
    },
    setTimeout,
    clearTimeout,
    crypto: { getRandomValues: (array) => array.fill(7) },
    fetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":true}' }),
    ResizeObserver: class { observe() {} disconnect() {} },
    document,
  }
  window.window = window
  window.parent = window

  return { window, document, headChildren, elements, windowListeners, documentListeners }
}

/* ------------------------------------------------------------------ 装载 */

/**
 * 把 client.js 装进一个假页面：拿回工厂返回的插件对象，
 * 以及一个能按需重渲染组件的 render 函数。
 */
function loadClient(options = {}) {
  const dom = makeDom()
  const react = makeReact()
  let registered = null
  dom.window.__ModuleLoader__ = { load: (definition) => { registered = definition } }

  const context = vm.createContext({
    window: dom.window,
    document: dom.document,
    Element: class Element {},
    crypto: dom.window.crypto,
    fetch: dom.window.fetch,
    ResizeObserver: dom.window.ResizeObserver,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    console,
    Object,
    Array,
    String,
    Number,
    Date,
    Math,
    JSON,
    Symbol,
    Promise,
    Set,
    Map,
    Error,
  })
  vm.runInContext(SOURCE, context)

  const plugin = registered.factory((name) => {
    assert.equal(name, 'react', '客户端只该 require("react")')
    return react.React
  })

  /** 把某个 slot 的组件跑一次；同一 slot 反复渲染共享 hook 状态与连接。 */
  function renderSlot(slotId, props) {
    const entry = slotRegistrations.find((item) => item.id === slotId)
    assert.ok(entry, `没有注册 slot ${slotId}`)
    return react.render(entry.component, props ?? {}, slotId)
  }

  /** 卸载某个 slot（跑 effect cleanup，等价于面板从页面上消失）。 */
  function unmountSlot(slotId) {
    react.unmount(slotId)
  }

  // apply 之后才有 slot 注册；这里先跑一次 apply。
  const slotRegistrations = []
  const effects = []
  const dictionaries = new Map()
  const ctx = {
    effect(fn, label) {
      const cleanup = fn()
      effects.push({ label, cleanup })
      return { dispose: () => cleanup?.() }
    },
    locale: {
      register(ns, dict) { dictionaries.set(ns, dict) },
      bind(ns) { return (key) => dictionaries.get(ns)?.['zh']?.[key] ?? key },
    },
    slots: {
      inject(owner, install) { install() },
      register(registration, component) {
        slotRegistrations.push({ ...registration, component })
        return { dispose() {} }
      },
    },
  }
  // 主题服务是可选的（生产里走 `ctx.get('theme')`）：只有要验浅色时才挂上。
  if (options.theme === 'light') {
    ctx.get = (key) => (key === 'theme'
      ? { getTheme: () => ({ active: { id: 'light', colorScheme: 'light' } }) }
      : undefined)
  }
  const instance = plugin.apply(ctx)

  return {
    registered, plugin, instance, ctx, dom, react,
    slotRegistrations, effects, dictionaries,
    renderSlot, unmountSlot, render: react.render,
  }
}

/**
 * 在元素树里找第一个满足条件的节点。函数组件（图标那类）先按真渲染路径
 * 展开成它返回的宿主元素，再往下找。
 */
function findNode(tree, predicate, depth = 0) {
  if (!tree || typeof tree !== 'object' || depth > 6) return null
  if (typeof tree.type === 'function') {
    return findNode(tree.type(tree.props ?? {}), predicate, depth + 1)
  }
  if (tree.type && predicate(tree)) return tree
  for (const child of tree.children ?? []) {
    const found = findNode(child, predicate, depth)
    if (found) return found
  }
  return null
}

const byClass = (name) => (node) => typeof node.props?.className === 'string' && node.props.className.split(' ').includes(name)

/* -------------------------------------------------------------------- 用例 */

test('注册：ModuleLoader id 与包名一致，只 require react', () => {
  const loaded = loadClient()
  assert.equal(loaded.registered.id, PKG.name, 'id 必须是包名，否则客户端插件加载不到')
  assert.equal(typeof loaded.plugin.apply, 'function')
  // 跨 realm 的数组不能 deepStrictEqual 比（原型不同），逐个比。
  assert.equal(loaded.plugin.inject.length, 3)
  assert.deepEqual([...loaded.plugin.inject], ['slots', 'locale', 'theme'])
})

test('apply：注册字典、挂样式、注册两个 slot', () => {
  const loaded = loadClient()
  assert.ok(loaded.dictionaries.has('boundless.ui'))
  assert.equal(loaded.dictionaries.get('boundless.ui').zh.tab, '画板')
  assert.equal(loaded.dictionaries.get('boundless.ui').en.tab, 'Canvas')

  const style = loaded.dom.headChildren.find((node) => node.attributes['data-plugin-boundless'] !== undefined)
  assert.ok(style, '样式应该挂到 document.head 上')
  assert.match(style.textContent, /\.bl-headBtn/)
  assert.match(style.textContent, /\.bl-sheet/)

  const ids = loaded.slotRegistrations.map((r) => r.id).sort()
  assert.deepEqual(ids, ['boundless-sheet', 'boundless-trigger'])
  const trigger = loaded.slotRegistrations.find((r) => r.id === 'boundless-trigger')
  assert.equal(trigger.name, 'conversation.session.header.utilities')
  // 排在 git-review(-20) 左边。
  assert.ok(trigger.order < -20, `触发器要排在 git-review 左边，实际 order=${trigger.order}`)
  const sheet = loaded.slotRegistrations.find((r) => r.id === 'boundless-sheet')
  assert.equal(sheet.name, 'shell.overlay')
})

test('页头芯片：形制照 SessionPanelToggle，点一下展开', () => {
  const loaded = loadClient()
  const button = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  assert.ok(button, '页头要有一个 button')
  assert.equal(button.props.className, 'bl-headBtn')
  assert.equal(button.props['aria-expanded'], 'false')
  assert.equal(button.props['aria-label'], '打开无边画板')
  assert.equal(button.props.type, 'button')

  // 图标段：16px 的 SVG 记号（与插件图标同一份画）。
  const glyph = findNode(button, (node) => node.type === 'span' && byClass('bl-headBtnGlyph')(node))
  assert.ok(glyph, '按钮里要有图标段')
  assert.equal(glyph.children.length, 1, '图标段里放一个 SVG')

  // 点一下 → store 翻成 open（浮窗那一侧读的是同一份 store）。
  button.props.onClick()
  const after = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  assert.equal(after.props['aria-expanded'], 'true')
  assert.equal(after.props['aria-label'], '收起无边画板')
})

test('浮窗：展开后渲染出指向插件资源路由的 iframe', async () => {
  const loaded = loadClient()
  // 先点开。
  const triggerButton = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  triggerButton.props.onClick()

  // 浮窗第一次渲染：phase 从 closed 翻到 open，并重新安排一次渲染。
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))

  let sheetTree = loaded.renderSlot('boundless-sheet')
  assert.ok(sheetTree, '展开后浮窗应该有内容')
  const dialog = findNode(sheetTree, (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.ok(dialog, '浮窗要有 data-boundless-sheet 标记')
  assert.equal(dialog.props.role, 'dialog')
  // 画板自己只有暗色 palette，所以画布那层兜底底色要跟着 DSH 的明暗走。
  assert.equal(dialog.props['data-bl-theme'], 'dark', '没有主题服务时按深色（画板自己的默认）')

  const frame = findNode(sheetTree, (node) => node.type === 'iframe')
  assert.ok(frame, '浮窗里要有 iframe')
  // 画板要用 IndexedDB 存档，所以不能加 sandbox（opaque origin 会禁掉它）。
  assert.equal(frame.props.sandbox, undefined)
  assert.equal(frame.props.allow, 'clipboard-read; clipboard-write')

  // 面板已经往外发过握手了：替画板回一条 ready，连接就成立、iframe 就有地址了。
  const handshake = frame.posted.find((message) => message.type === 'handshake')
  assert.ok(handshake, '面板应该主动握手')
  assert.equal(handshake.channel, 'boundless')
  loaded.dom.window.__fire('message', {
    origin: 'http://127.0.0.1:63269',
    source: frame.node.contentWindow,
    data: { channel: 'boundless', type: 'ready', nonce: handshake.nonce },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))

  sheetTree = loaded.renderSlot('boundless-sheet')
  const frameAgain = findNode(sheetTree, (node) => node.type === 'iframe')
  assert.match(frameAgain.props.src ?? '', /^\/plugins\/boundless\/app\/\?canvas=/)
  assert.match(frameAgain.props.title ?? '', /画板/)
  // 连上之后要报一次「属性面板默认收起」：浮层默认是收着的。
  // 连接持有的是第一次渲染那个 iframe 的 contentWindow（真 DOM 里换个地址也是同一个
  // 元素），所以两次渲染的记账都要看。
  const posted = [...(frame.posted ?? []), ...(frameAgain.posted ?? [])]
  assert.ok(
    posted.some((message) => message.type === 'inspector' && message.open === false),
    '握手成立后要报一次属性面板的默认状态',
  )
  const themePost = posted.find((message) => message.type === 'theme')
  assert.equal(themePost?.mode, 'dark', '握手成立后也要把明暗报给画板')
  assert.equal(themePost?.accent, '#60a5fa', '激活蓝用 DSH 色板的 blue-400（深色一套）')
  assert.match(CLIENT_SOURCE, /--dsw-static-blue-400/, '深色激活蓝要读 DSH 的 blue token，不是自己拍的颜色')
  const dialog0 = findNode(loaded.renderSlot('boundless-sheet'), (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.equal(dialog0.props.style['--bl-accent'], '#60a5fa', '浮窗根上要带 --bl-accent，面板开关和画板顶栏共用')
  // 面板收起来时要把连接断掉（注销登记、清掉挂着的调用）。
  loaded.unmountSlot('boundless-sheet')
})

test('主题：DSH 是浅色时，浮窗按浅色渲染并把明暗报给画板', async () => {
  const loaded = loadClient({ theme: 'light' })
  // 触发器要带 sessionId：没有会话 id，浮窗根本不会去连画板。
  const trigger = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.props?.['data-boundless-trigger'] !== undefined)
  trigger.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))

  const sheetTree = loaded.renderSlot('boundless-sheet')
  const dialog = findNode(sheetTree, (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.equal(dialog.props['data-bl-theme'], 'light', '浅色时画布兜底底色也要是浅的')
  assert.match(CLIENT_SOURCE, /ctx\.get\('theme'\)/, '主题要从 DSH 的主题服务读')
  assert.match(CLIENT_SOURCE, /ctx\.on\('theme\/change'/, '主题切换只走 theme/change 这一条通道')

  const frame = findNode(sheetTree, (node) => node.type === 'iframe')
  const handshake = frame.posted.find((message) => message.type === 'handshake')
  loaded.dom.window.__fire('message', {
    origin: 'http://127.0.0.1:63269',
    source: frame.node.contentWindow,
    data: { channel: 'boundless', type: 'ready', nonce: handshake.nonce },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const frameAgain = findNode(loaded.renderSlot('boundless-sheet'), (node) => node.type === 'iframe')
  // 连接持有的是第一次渲染那个 iframe 的 contentWindow（真 DOM 里换地址还是同一个元素），
  // 所以两次渲染的记账都要看。
  const posted = [...frame.posted, ...(frameAgain?.posted ?? [])].filter((message) => message.type === 'theme')
  assert.ok(posted.length >= 1, '要把明暗报给画板')
  assert.equal(posted[posted.length - 1].mode, 'light')
  assert.equal(posted[posted.length - 1].accent, '#2563eb', '浅色用 DSH 色板的 blue-600（浅底上要压深）')
  assert.match(CLIENT_SOURCE, /--dsw-static-blue-600/)
  assert.equal(dialog.props.style['--bl-accent'], '#2563eb')
  loaded.unmountSlot('boundless-sheet')
})

test('主题：slot 的 useTheme 标准 prop 优先于模块里的 store', async () => {
  // 宿主（ui-theme）通过 slots.provideRoot 把 useTheme 发给每个 slot 组件；就算 apply 的
  // 那一刻 ctx.get('theme') 还没就绪（store 停在默认的深色），组件照样要能读到明暗。
  const loaded = loadClient()
  const useTheme = (selector) => selector({ active: { id: 'light', colorScheme: 'light' } })
  const trigger = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.props?.['data-boundless-trigger'] !== undefined)
  trigger.props.onClick()
  loaded.renderSlot('boundless-sheet', { useTheme })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const sheetTree = loaded.renderSlot('boundless-sheet', { useTheme })
  const dialog = findNode(sheetTree, (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.equal(dialog.props['data-bl-theme'], 'light', 'useTheme 说浅色，画布兜底底色就是浅的')
  assert.equal(dialog.props.style['--bl-accent'], '#2563eb', '激活蓝也按 useTheme 的明暗挑')
  assert.match(CLIENT_SOURCE, /props\.useTheme/, 'slot 的标准 prop useTheme 是首选通道')
  assert.match(CLIENT_SOURCE, /inject: \['slots', 'locale', 'theme'\]/, 'inject 里声明 theme，useTheme 才保证已发布')

  const frame = findNode(sheetTree, (node) => node.type === 'iframe')
  const handshake = frame.posted.find((message) => message.type === 'handshake')
  loaded.dom.window.__fire('message', {
    origin: 'http://127.0.0.1:63269',
    source: frame.node.contentWindow,
    data: { channel: 'boundless', type: 'ready', nonce: handshake.nonce },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const frameAgain = findNode(loaded.renderSlot('boundless-sheet', { useTheme }), (node) => node.type === 'iframe')
  const posted = [...frame.posted, ...(frameAgain?.posted ?? [])].filter((message) => message.type === 'theme')
  assert.ok(posted.length >= 1, '要把明暗报给画板')
  assert.equal(posted[posted.length - 1].mode, 'light', '报给画板的明暗跟着 useTheme 走')
  loaded.unmountSlot('boundless-sheet')
})

test('浮窗几何：宽度 = 聊天区宽 − 24，左右各 12px，从聊天区顶边往下 8px', async () => {
  const loaded = loadClient()
  const chat = { getBoundingClientRect: () => ({ left: 240, top: 72, right: 1340, bottom: 772, width: 1100, height: 700 }) }
  const tabsRow = { getBoundingClientRect: () => ({ left: 260, top: 40, right: 1312, bottom: 70, width: 1052, height: 30 }) }
  loaded.dom.document.querySelector = (selector) => {
    if (selector === '[data-conversation-region="chat"]') return chat
    if (selector === '[data-conversation-tabs]') return { parentElement: tabsRow }
    return null
  }
  const triggerButton = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  triggerButton.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))
  // 这一轮跑 effect（量完落 rect），下一轮读到的才是量好的几何。
  loaded.renderSlot('boundless-sheet')

  const dialog = findNode(loaded.renderSlot('boundless-sheet'), (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.equal(dialog.props.style.left, '252px', '聊天区左边 + 12px')
  assert.equal(dialog.props.style.width, '1076px', '聊天区宽 − 24px：两边各 12px，且不再封顶 1280')
  assert.equal(dialog.props.style.top, '80px', '标题栏下沿（聊天区顶边）+ 8px')
  assert.match(CLIENT_SOURCE, /data-conversation-region="chat"/, '聊天区按会话列里那块 .body 量（不是带内边距的表头标签条）')
  assert.match(CLIENT_SOURCE, /new ResizeObserver\(measure\)/, '会话列变宽 / 移位（侧栏、右侧面板）要重新量')
  loaded.unmountSlot('boundless-sheet')
})

test('浮窗几何：量不到聊天区就退回窗口宽，仍然左右各 12px', async () => {
  const loaded = loadClient()
  loaded.dom.document.querySelector = () => null
  const triggerButton = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  triggerButton.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))
  loaded.renderSlot('boundless-sheet')

  const dialog = findNode(loaded.renderSlot('boundless-sheet'), (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.equal(dialog.props.style.left, '12px', '窗口宽 1440 − 24 之后两边各 12px')
  assert.equal(dialog.props.style.width, '1416px')
  loaded.unmountSlot('boundless-sheet')
})

test('浮窗的影：四周都有，底是叠了实色的（背景文字不透上来）', () => {
  const loaded = loadClient()
  const style = loaded.dom.headChildren.find((node) => node.attributes['data-plugin-boundless'] !== undefined)
  const css = stripCssComments(style.textContent)
  const sheetRule = css.match(/\.bl-sheet\s*\{([^}]*)\}/)?.[1] ?? ''
  const shadow = sheetRule.match(/box-shadow:\s*([^;]+);/)?.[1] ?? ''

  // 以前只有朝下的影（0 18px 48px）：顶边与两侧没有，边上的聊天文字看着像贴进面板。
  assert.match(shadow, /(^|,)\s*0 0 24px rgb\(/, '要有一层不偏心的影，上下左右都盖住')
  assert.match(shadow, /0 24px 64px rgb\(/, '朝下的远影也留着')
  // 深色底上黑影要更实，单独一套。
  const darkRule = css.match(/\.bl-sheet\[data-bl-theme='dark'\]\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(darkRule, /box-shadow:/, '深色单独给一套更实的影')
  assert.match(darkRule, /0 0 28px rgb\(/, '深色也要四周都有')

  // 底：DSH 的层色叠在一层实色（bg-base）上 —— 层色要是被主题调成半透明，也不透底下的字。
  assert.match(sheetRule, /background:\s*linear-gradient\(var\(--dsw-alias-bg-layer-1/, '层色下面要垫一层实色')
  assert.match(sheetRule, /\),\s*var\(--dsw-alias-bg-base\)\s*;/, '最底下那层实色是 DSH 的 bg-base')
  assert.doesNotMatch(sheetRule, /background:\s*var\(--dsw-alias-bg-layer-1\)\s*;/, '不能只有一层可能半透明的层色')
})

test('浮窗：面板顶栏压在画板顶栏那一行上，不再有第二条标题栏', async () => {
  const loaded = loadClient()
  const style = loaded.dom.headChildren.find((node) => node.attributes['data-plugin-boundless'] !== undefined)
  const css = stripCssComments(style.textContent)
  const headRule = css.match(/\.bl-sheetHead\s*\{([^}]*)\}/)?.[1] ?? ''

  // 绝对定位的覆盖条：46px 正好是画板的 --bar-h，空白处不吃指针事件
  // （那块地方底下是画板自己的工具按钮）。
  assert.match(headRule, /position:\s*absolute/)
  assert.match(headRule, /height:\s*46px/)
  assert.match(headRule, /pointer-events:\s*none/)
  assert.doesNotMatch(headRule, /border-bottom:\s*1px/, '顶上再画一条分隔线就又成两条标题栏了')
  assert.match(css, /\.bl-sheetHead\s*>\s*\*\s*\{[^}]*pointer-events:\s*auto/)

  // 顶栏实测宽度要报给画板（画板用它留出等宽空位）；也不再需要把按钮推到
  // 最右边的占位块 —— 按钮现在只占顶栏自己那一段。
  assert.match(CLIENT_SOURCE, /type: 'headWidth'/)
  assert.doesNotMatch(css, /\.bl-spacer/)
  // 提示条自己是浮的：塞回顶栏就会把画板那排工具推一下。
  assert.match(css, /\.bl-notice\s*\{[^}]*position:\s*absolute/)
  assert.doesNotMatch(css, /\.bl-ok\s*\{/, '提示不该再塞回顶栏里')

  const triggerButton = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  triggerButton.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const sheetTree = loaded.renderSlot('boundless-sheet')
  assert.ok(findNode(sheetTree, byClass('bl-headInner')), '顶栏内容要收在一个能测宽的容器里')
  assert.ok(findNode(sheetTree, byClass('bl-frameWrap')), '画布那一块还在')
  // 「属性」开关：画板自己没有这个按钮，开合由面板这边说了算，默认收起。
  const propsBtn = findNode(sheetTree, (node) => node.type === 'button' && node.props?.['aria-label'] === '属性')
  assert.ok(propsBtn, '顶栏要有「属性」开关')
  assert.equal(propsBtn.props['aria-pressed'], 'false', '默认是收起状态')
  // 开关不铺底、只亮图标（品牌色）；三颗图标键无边框，和画板工具栏那排按键长一个样。
  assert.match(css, /\.bl-btn--on:not\(:disabled\)[^{]*\{[^}]*color:\s*var\(--bl-accent,\s*var\(--dsw-alias-brand-primary\)\)/, '开着的开关只亮图标，颜色跟着 DSH 的蓝')
  assert.doesNotMatch(css, /\.bl-btn--on:not\(:disabled\)[^{]*\{[^}]*background:\s*var\(--dsw-alias-interactive-bg-hover\)/, '开关不该铺底色')
  assert.match(css, /\.bl-btn--icon \{[^}]*border-color:\s*transparent;[^}]*color:\s*var\(--dsw-alias-label-secondary\)/, '三颗图标键要无边框，平时是次级字色')
  // 面板顶栏这几颗都是图标按钮：文案留在 title / aria-label 里，按钮里是 SVG 记号（省下的
  // 宽度就是画板的宽度），顶上不再挂关闭按钮。
  for (const label of ['适应窗口', '属性']) {
    const btn = findNode(sheetTree, (node) => node.type === 'button' && node.props?.['aria-label'] === label)
    assert.ok(btn, `要有一颗「${label}」图标按钮`)
    // 按钮里面只有一个「记号组件」的元素（它的 type 是函数），没有文字子节点。
    assert.equal(typeof btn.children[0]?.type, 'function', `「${label}」按钮里该是 SVG 记号，不是文字`)
    assert.ok(btn.children.every((child) => typeof child !== 'string'), `「${label}」按钮里不该再留文字标签`)
  }
  // 导出 PNG 搬去了画板顶栏的最右侧（桥把它插进 `#bar .group.right` 的末尾），
  // 面板顶栏这边不再留第二颗。
  assert.equal(
    findNode(sheetTree, (node) => node.type === 'button' && /导出 PNG/.test(node.props?.['aria-label'] ?? '')),
    null,
    '导出 PNG 不在面板顶栏里了',
  )
  assert.match(CLIENT_SOURCE, /if \(data\.type === 'export'\) \{\s*\n\s*if \(this\.onExport\) this\.onExport\(\)/)
  // 图层栏那颗按钮：默认灭着（画板那边默认是隐藏），状态由画板报回来。
  const layersBtn = findNode(sheetTree, (node) => node.type === 'button' && node.props?.['aria-label'] === '图层')
  assert.ok(layersBtn, '顶栏要有「图层」开关')
  assert.equal(layersBtn.props['aria-pressed'], 'false', '默认是隐藏的')
  assert.equal(typeof layersBtn.children[0]?.type, 'function', '「图层」按钮里该是 SVG 记号，不是文字')
  // 点它只发意图，不自己记账：桥改完 class 会回报，按钮跟着亮。
  assert.match(CLIENT_SOURCE, /type: 'layers', open: !layersOpen/)
  assert.match(CLIENT_SOURCE, /if \(data\.type === 'layers'\) \{\s*\n\s*this\.onState\(\{ layersOpen: data\.open === true \}\)/)
  assert.equal(
    findNode(sheetTree, (node) => node.type === 'button' && node.props?.['aria-label'] === '关闭'),
    null,
    '顶上不再挂关闭按钮：收面板靠页头那颗画板按钮 / Esc',
  )
  loaded.unmountSlot('boundless-sheet')
})

test('浮窗：点面板外面不再自动收起（只认 × / 页头按钮 / Esc）', () => {
  const loaded = loadClient()
  assert.ok(loaded)
  // 以前这里挂着一条「点外面就收起」：面板压在会话区上，随手点一下对话就没了，
  // 每点一次都得重开。收起现在必须是明确动作。
  assert.doesNotMatch(CLIENT_SOURCE, /document\.addEventListener\('pointerdown'/)
  // Esc 仍然收（在画板里按的 Esc 由桥转回来）。
  assert.match(CLIENT_SOURCE, /document\.addEventListener\('keydown', onKey\)/)
  // 页头那颗芯片自己还留着开关。
  assert.match(CLIENT_SOURCE, /setSheetOpen\(!open\)/)
})

test('面板顶栏：适应 / 图层 / 属性三颗按钮都有自己的气泡（data-tip，不用原生 title）', async () => {
  const loaded = loadClient()
  const triggerButton = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  triggerButton.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const tree = loaded.renderSlot('boundless-sheet')

  for (const label of ['适应窗口', '图层', '属性']) {
    const btn = findNode(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === label)
    assert.ok(btn, `要有「${label}」按钮`)
    assert.equal(btn.props['data-tip'], label, `「${label}」要挂 data-tip`)
    assert.equal(btn.props.title, undefined, '不要原生 title：又慢又不跟主题')
  }
  // 三颗收成一组，组内间距 3px —— 和画板顶栏里那几组按键一样（不是松散的 8px）。
  const btnGroup = findNode(tree, byClass('bl-headBtns'))
  assert.ok(btnGroup, '三颗图标键要收成一组')
  assert.equal(btnGroup.children.filter((child) => child.type === 'button').length, 3)
  assert.match(CLIENT_SOURCE, /\.bl-headBtns \{ display: inline-flex; align-items: center; gap: 3px; flex: none; \}/)

  // 聚焦立刻出气泡（悬停那条是 200ms 后出，这里不睡 200ms 也能验）。
  const propsBtn = findNode(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '属性')
  // 「属性」那颗的图标要简化：原来是三条滑杆、滑钮是 r=2 的描边圈，16px 下三行互相压住、
  // 横线又从圈里穿过去，糊成一团。现在两根滑杆、实心滑钮（r=1.7）。
  const propsGlyph = findNode(propsBtn, (n) => n.type === 'svg')
  assert.ok(propsGlyph, '属性按钮里要有 svg 图标')
  assert.equal(propsGlyph.children.filter((k) => k.type === 'path').length, 2, '两根滑杆（原来是三根）')
  assert.equal(propsGlyph.children.filter((k) => k.type === 'circle').length, 2, '两颗滑钮')
  for (const knob of propsGlyph.children.filter((k) => k.type === 'circle')) {
    assert.equal(knob.props.fill, 'currentColor', '滑钮做实心：横线不再从圈里穿过去')
    assert.ok(knob.props.r < 2, '滑钮收小，不再和相邻那行压在一起')
  }
  const node = { getBoundingClientRect: () => ({ left: 400, right: 426, top: 60, bottom: 86, width: 26, height: 26 }) }
  propsBtn.props.onFocus({ currentTarget: node })
  await new Promise((resolve) => setTimeout(resolve, 20))
  const after = loaded.renderSlot('boundless-sheet')
  const tip = findNode(after, (n) => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('bl-tip'))
  assert.ok(tip, '聚焦后应该冒出气泡')
  assert.ok(tip.props.className.split(' ').includes('bl-tip--bar'), '面板顶栏这三颗的气泡用自己的修饰类（形制照画板的气泡）')
  assert.equal(tip.props.role, 'tooltip')
  assert.equal(tip.props['data-side'], 'bottom', '挂在按钮正下方（和页头芯片的气泡同一套定位约定）')
  assert.equal(tip.props.style.left, '413px', '水平居中在按钮正下方')
  assert.equal(tip.props.style.top, '94px', '按钮下沿再留 8px')
  assert.equal(findNode(tip, (n) => n.props?.className === 'bl-tipLabel')?.children?.[0], '属性')
  // 颜色走那套 .bl-tip（DSH 自己的 tooltip token），深浅色自动跟。
  assert.match(CLIENT_SOURCE, /\.bl-tip \{[^}]*background: var\(--dsw-alias-tooltip-bg\); color: var\(--dsw-alias-tooltip-label\)/)
  // 形制照画板自己的气泡：12.5px 字 / 6×9 内边距 / 5px 圆角 / 同样那一下「果冻」。
  assert.match(CLIENT_SOURCE, /\.bl-tip\.bl-tip--bar \{[^}]*padding: 6px 9px;[^}]*font-size: 12\.5px;[^}]*border-radius: 5px/)
  assert.match(CLIENT_SOURCE, /@keyframes bl-bar-tip-jelly \{[\s\S]*?scale\(1\.045\)/)

  // 离开（失焦）就收。
  propsBtn.props.onBlur()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(findNode(loaded.renderSlot('boundless-sheet'), (n) => typeof n.props?.className === 'string' && n.props.className.split(' ').includes('bl-tip')), null)
  loaded.unmountSlot('boundless-sheet')
})

test('导出：画板顶栏那颗按钮点下来，面板真的跑导出流程（exportPNG）', async () => {
  const loaded = loadClient()
  // 先点开面板，浮窗才会渲染。
  const triggerButton = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  triggerButton.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const frame = findNode(loaded.renderSlot('boundless-sheet'), (node) => node.type === 'iframe')
  // 画板顶栏那颗按钮（桥插进 `#bar .group.right` 的）点了之后，消息原样转到这里。
  // 面板每重排一次就重建一次连接（nonce 跟着换），所以取「最后一次握手」的 nonce，
  // 并且在这一段同步执行里就发出去 —— 中间一 await，就可能已经换了新连接。
  const liveNonce = [...(frame.posted ?? [])].reverse().find((message) => message.type === 'handshake')?.nonce
  assert.ok(liveNonce, '面板应该已经握过手了')
  loaded.dom.window.__fire('message', {
    origin: 'http://127.0.0.1:63269',
    source: frame.node.contentWindow,
    data: { channel: 'boundless', type: 'export', nonce: liveNonce },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))

  const sheetTree = loaded.renderSlot('boundless-sheet')
  // 过程中先挂一块「导出中…」的药丸：那颗按钮长在画板那一行里，没有自己的忙碌态。
  const notice = findNode(sheetTree, (node) => node.props?.className?.includes?.('bl-notice'))
  const call = (frame.posted ?? []).find((message) => message.type === 'call' && message.tool === 'exportPNG')
  assert.ok(call, `点一下就该派一次 exportPNG 出去（已发出：${(frame.posted ?? []).map((m) => m.type).join(',')}）`)
  assert.equal(call.args?.scale, 2)
  loaded.unmountSlot('boundless-sheet')
})

test('样式：只用 --dsw-alias-* 系颜色，画布底色是唯一且写明的例外', () => {
  const loaded = loadClient()
  const style = loaded.dom.headChildren.find((node) => node.attributes['data-plugin-boundless'] !== undefined)
  const css = stripCssComments(style.textContent)

  // token 白名单：界面颜色一律走 DSH 的别名 token，外加几个尺寸/字体/缓动。
  // --bl-accent 不是新的颜色来源：它的值是 readAccent() 从 DSH 的 static-blue 色板读
  // 出来、写在浮窗 style 上的（明暗各一套），只是让面板的开关和画板顶栏的激活态
  // 共用同一个蓝。
  const allowed = /^--(dsw-alias-|dsw-radius-sm$|dsw-font-family$|ds-ease-in-out$|bl-accent$)/
  const tokens = Array.from(css.matchAll(/var\((--[a-z0-9-]+)/g), (match) => match[1])
  const stray = tokens.filter((token) => !allowed.test(token))
  assert.deepEqual(stray, [], `这些 token 不在允许清单里：${stray.join(', ')}`)

    // 硬编码颜色只准出现在画布底色那几条规则上（暗色一套、浅色一套）：画板自己只有
    // 暗色 palette，那块区域显示的不是 DSH 的界面。其余地方出现一律算违规。
    const canvasRuleLines = css.split('\n').filter((line) => /\.bl-frame/.test(line))
  const strayColors = css.split('\n')
    .filter((line) => /#[0-9a-f]{3,8}\b|rgba?\(/i.test(line))
    .filter((line) => !canvasRuleLines.includes(line))
    // 浮窗阴影是叠加的黑：这是阴影，不是界面颜色，DSH 自己的浮层也这么做。
    .filter((line) => !/box-shadow/.test(line))
  assert.deepEqual(strayColors, [], `样式里出现了硬编码颜色：${strayColors.join(' | ')}`)
})

test('样式：主按钮是实色主按钮，焦点圈可见，状态点用 warn token', () => {
  const loaded = loadClient()
  const style = loaded.dom.headChildren.find((node) => node.attributes['data-plugin-boundless'] !== undefined)
  const css = stripCssComments(style.textContent)
  const focusRule = css.match(/\.bl-btn:focus-visible\s*\{([^}]*)\}/)?.[1] ?? ''

  // 「导出 PNG」是浮窗里的主操作，得用实色主按钮的 token。
  // 用交互水洗色（interactive-bg-hover 只有 6% 不透明度）当主按钮底，
  // 层次就反了 —— 主按钮看起来比次级按钮还弱。
  const primaryRule = css.match(/\.bl-btn--primary\s*\{([^}]*)\}/)?.[1] ?? ''
  assert.match(primaryRule, /background:\s*var\(--dsw-alias-button-primary-fill\)/)
  assert.match(primaryRule, /color:\s*var\(--dsw-alias-label-primary-foreground\)/)
  assert.doesNotMatch(primaryRule, /interactive-bg-hover/, '主按钮的底不该是水洗色的 interactive-bg-hover')

  // 主按钮的悬停也要单独看：两条 hover 规则的选择器权重一样（都是 0,3,0），
  // 谁写在后面谁赢 —— 次级按钮那条不排除主按钮的话，悬停时实色底会被 8% 的
  // 水洗色顶掉，「导出 PNG」看起来比次级按钮还弱。
  const hoverRules = Array.from(css.matchAll(/\.bl-btn[^{]*:hover\s*\{([^}]*)\}/g), (m) => m[0])
  const primaryHover = hoverRules.find((rule) => rule.startsWith('.bl-btn--primary')) ?? ''
  assert.match(primaryHover, /background:\s*var\(--dsw-alias-button-primary-hover\)/,
    '主按钮悬停要用它自己的 hover token')
  assert.doesNotMatch(primaryHover, /interactive-bg-hover/)
  const secondaryHover = hoverRules.find((rule) => rule.startsWith('.bl-btn:not(:disabled)')) ?? ''
  assert.match(secondaryHover, /:not\(\.bl-btn--primary\)/,
    '次级按钮的悬停必须把主按钮排除掉')

  assert.match(focusRule, /outline:\s*2px solid var\(--dsw-alias-brand-primary\)/)
  assert.doesNotMatch(focusRule, /outline:\s*none/)

  // 状态点的忙碌色用 warn：写成 state-warning-primary 会 fallback 到 success，
  // 于是「Agent 在画」和「空闲」是同一个绿点。
  assert.match(css, /\.bl-dot--busy[^}]*var\(--dsw-alias-state-warn-primary\)/)
  assert.doesNotMatch(css, /state-warning-primary/, '--dsw-alias-state-warning-primary 这个 token 不存在')
})

test('面板：不再运行时注入样式（隐藏 AI 坞的 CSS 由 Host 发 HTML 时拼上）', () => {
  const loaded = loadClient()
  assert.doesNotMatch(CLIENT_SOURCE, /type: 'patch'/, '面板不该再发 patch 消息')
  assert.doesNotMatch(FRAME_BRIDGE_SOURCE, /applyCss|patched/, '桥不该再自己注入样式')
})

test('浮窗：收起时也一直在跑 —— 不点开就连上、就绪；点开只是显示 / 隐藏', async () => {
  const loaded = loadClient()
  // 只把页头芯片挂上（它把 sessionId 交给 store）—— 不点它，面板保持收起。
  const trigger = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  assert.equal(trigger.props['aria-expanded'], 'false')

  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))
  let tree = loaded.renderSlot('boundless-sheet')
  let dialog = findNode(tree, (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.ok(dialog, '收起时浮窗也在 DOM 里（iframe 不卸载，连接才留得住）')
  assert.ok(byClass('bl-sheet--hidden')(dialog), '收起 = bl-sheet--hidden，只是藏起来')
  assert.equal(dialog.props['aria-hidden'], 'true')
  let frame = findNode(tree, (node) => node.type === 'iframe')
  assert.ok(frame, 'iframe 一直挂着')
  assert.match(frame.props.src ?? '', /^\/plugins\/boundless\/app\/\?canvas=/, '没点开也已经有了地址')
  const handshake = frame.posted.find((message) => message.type === 'handshake')
  assert.ok(handshake, '面板收着也在握手，不等点开')

  // 替画板回 ready：收着的浮窗里状态已经是「就绪」。
  loaded.dom.window.__fire('message', {
    origin: 'http://127.0.0.1:63269',
    source: frame.node.contentWindow,
    data: { channel: 'boundless', type: 'ready', nonce: handshake.nonce },
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  tree = loaded.renderSlot('boundless-sheet')
  dialog = findNode(tree, (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.ok(byClass('bl-sheet--hidden')(dialog), '还是收着')
  const status = findNode(tree, (node) => byClass('bl-status')(node))
  assert.equal(status?.children?.[0], '就绪', '面板没点开，状态就已经是就绪')
  assert.ok(
    findNode(tree, (node) => typeof node.props?.className === 'string' && node.props.className.includes('bl-dot--ready')),
    '状态点是 ready 的绿点',
  )
  // 连接不再挂在浮窗的开合上：收起不会 dispose。
  assert.doesNotMatch(CLIENT_SOURCE, /if \(phase !== 'open'\) return undefined/, '连接不再等浮窗展开')
  assert.match(CLIENT_SOURCE, /\}, \[sessionId, nonce\]\)/, '连接只看 sessionId / 重连 nonce')

  // 点一下页头芯片：只是把 hidden 摘掉，浮窗显示出来。
  trigger.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))
  tree = loaded.renderSlot('boundless-sheet')
  dialog = findNode(tree, (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.equal(dialog.props.className, 'bl-sheet', '点开后不再是 hidden')
  assert.equal(dialog.props['aria-hidden'], undefined)
  assert.ok(findNode(tree, (node) => node.type === 'iframe'), '还是同一块浮窗，iframe 没被卸掉')

  // 再点一下收起：先播退出动画 → 170ms 后回到 hidden；iframe 仍在 DOM 里。
  const triggerAfterOpen = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  triggerAfterOpen.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 200))
  tree = loaded.renderSlot('boundless-sheet')
  dialog = findNode(tree, (node) => node.props?.['data-boundless-sheet'] !== undefined)
  assert.ok(byClass('bl-sheet--hidden')(dialog), '收起后只是 hidden')
  assert.ok(findNode(tree, (node) => node.type === 'iframe'), '收起不卸载 iframe')

  // hidden 只是藏（visibility + 不吃指针）—— 不能 display:none，那样 iframe 的布局尺寸会成 0。
  const style = loaded.dom.headChildren.find((node) => node.attributes['data-plugin-boundless'] !== undefined)
  const css = stripCssComments(style.textContent)
  assert.match(css, /\.bl-sheet--hidden \{[^}]*visibility: hidden;[^}]*opacity: 0;[^}]*pointer-events: none;/)
  assert.doesNotMatch(css, /\.bl-sheet--hidden \{[^}]*display: none/)

  loaded.unmountSlot('boundless-sheet')
})

/** 注释里的字面量不算违规：说明用 `#0a0a0a` 是画板的画布色并不犯法。 */
function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

test('属性面板：选中元素自动弹出，取消选中自动隐藏', async () => {
  const loaded = loadClient()
  const triggerButton = findNode(loaded.renderSlot('boundless-trigger', { sessionId: 'session-1' }), (node) => node.type === 'button')
  triggerButton.props.onClick()
  loaded.renderSlot('boundless-sheet')
  await new Promise((resolve) => setTimeout(resolve, 20))

  // 假 React 不比较 deps：每次 renderSlot 都会重跑 effect、换一个新 link 与新的 iframe 节点。
  // 所以每步都重新取「当前这一帧」的 iframe / 握手 nonce，消息的 source 也用它 ——
  // 真页面里 iframe 的 contentWindow 不会换，这里只能跟着替身走。
  const frames = []
  let snap = null
  const snapshot = () => {
    const tree = loaded.renderSlot('boundless-sheet')
    const frame = findNode(tree, (node) => node.type === 'iframe')
    const btn = findNode(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '属性')
    const handshake = frame.posted.find((message) => message.type === 'handshake')
    frames.push(frame)
    snap = { tree, frame, nonce: handshake?.nonce, pressed: btn.props['aria-pressed'] }
    return snap
  }
  const allInspector = () => frames.flatMap((frame) => frame.posted)
    .filter((message) => message.type === 'inspector')
    .map((message) => message.open)
  const send = async (type, extra) => {
    loaded.dom.window.__fire('message', {
      origin: 'http://127.0.0.1:63269',
      source: snap.frame.node.contentWindow,
      data: { channel: 'boundless', type, nonce: snap.nonce, ...extra },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    return snapshot()
  }
  const select = (ids) => send('selection', { ids, count: ids.length })

  snapshot()
  await send('ready')
  assert.equal(snap.pressed, 'false', '没有选中：属性面板默认收着')

  // 点中一张卡片：桥报 selection → 面板自动把属性面板弹出来。
  await select(['c1'])
  assert.equal(snap.pressed, 'true', '选中元素 → 属性面板自动弹出')
  assert.equal(allInspector().at(-1), true, '弹出要报给画板（挂 bl-insp-open）')

  // 加选 / 换选另一个元素：选区非空就保持开着。
  await select(['c1', 'c2'])
  assert.equal(snap.pressed, 'true', '多选也保持开着')
  await select(['c2'])
  assert.equal(snap.pressed, 'true', '换选另一个元素仍开着')

  // 点了空白 / 按 Esc 清空选中：桥报空选区 → 自动隐藏。
  await select([])
  assert.equal(snap.pressed, 'false', '取消选中 → 自动隐藏')
  assert.equal(allInspector().at(-1), false, '隐藏也要报给画板（摘 bl-insp-open）')

  // 再选中：又弹出来。
  await select(['c3'])
  assert.equal(snap.pressed, 'true')

  // 用户手动点「属性」把它关掉：同一个选区不会被自动弹回来。
  const propsBtn = findNode(snap.tree, (node) => node.type === 'button' && node.props?.['aria-label'] === '属性')
  propsBtn.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  snapshot()
  assert.equal(snap.pressed, 'false', '手动关掉照旧有效')
  await select(['c3'])
  assert.equal(snap.pressed, 'false', '选区没变就不再弹回来')

  // 选区清了再选回来 → 重新自动弹出。
  await select([])
  await select(['c3'])
  assert.equal(snap.pressed, 'true')

  loaded.unmountSlot('boundless-sheet')
})

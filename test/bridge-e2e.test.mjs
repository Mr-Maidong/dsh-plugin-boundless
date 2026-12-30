/**
 * 两半桥接在一起：页面里的面板 ↔ 画板页里的桥。
 *
 * `client.test.mjs` 单独验面板那一半，`frame-bridge.test.mjs` 单独验画板那一半。
 * 这里把两半放进同一个假世界，让 postMessage 真的把消息送到对面 ——
 * 验的是两边**消息契约**是否对得上（channel / nonce / type 字段名），
 * 以及一次派活是不是真的落到 `window.archboard.call` 上。
 *
 * 这一层最容易「两边各自都对、合起来不通」：字段名差一个字母，两份单测全绿，
 * 真页面上画板一动不动。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SOURCE = await readFile(path.join(root, 'client.js'), 'utf8')
const BRIDGE_SOURCE = await readFile(path.join(root, 'src', 'client', 'frame-bridge.js'), 'utf8')

const ORIGIN = 'http://127.0.0.1:63269'
const SESSION_ID = 'session-1'

/* ------------------------------------------------------------ 极简 React */

function makeReact(frameWindowIn) {
  const instances = new Map()
  const scheduled = new Set()
  let current = null
  let cursor = 0
  let pendingEffects = []

  const instanceFor = (key) => {
    let instance = instances.get(key)
    if (!instance) {
      instance = { states: [], effects: [], deps: [], mounted: false }
      instances.set(key, instance)
    }
    return instance
  }

  const registry = new Map()

  /**
   * 同一个 iframe 节点 = 同一个 window，跟真浏览器一样。
   * 每次渲染都换一个 window 的话，连接那一侧按 `event.source` 就认不出对端了。
   */
  const frameWindow = frameWindowIn

  /** 安排一次重渲染；同一 key 不重复排队。 */
  const rerender = (key) => {
    if (!instanceFor(key).mounted) return
    if (scheduled.has(key)) return
    scheduled.add(key)
    queueMicrotask(() => {
      scheduled.delete(key)
      // 与真 React 一样沿用上一次的 props：组件里读 props.sessionId 之类的
      // 地方不能因为重渲染收到 null。
      render(registry.get(key), instanceFor(key).lastProps, key)
    })
  }

  /** 测试收尾：跑一遍所有 cleanup（面板据此 dispose，停掉 claim 长轮询）。 */
  const disposeAll = () => {
    for (const [, instance] of instances) {
      for (const cleanup of instance.effects ?? []) {
        if (typeof cleanup === 'function') cleanup()
      }
      instance.effects = []
      instance.mounted = false
    }
    scheduled.clear()
  }

  const React = {
    createElement(type, props, ...children) {
      const element = {
        type,
        props: props ?? {},
        posted: [],
        children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
      }
      if (typeof type === 'string') {
        const attrs = {}
        const node = {
          tagName: type.toUpperCase(),
          attributes: attrs,
          style: {},
          dataset: {},
          children: [],
          contentWindow: null,
          setAttribute(name, value) { attrs[name] = value },
          getAttribute(name) { return attrs[name] },
          appendChild(child) { this.children.push(child); return child },
          removeChild() {},
          remove() {},
          getBoundingClientRect: () => ({ left: 400, top: 96, right: 428, bottom: 124, width: 28, height: 28 }),
          contains: () => false,
          closest: () => null,
        }
        element.node = node
        if (type === 'iframe') {
          // 真页面里同一个 iframe 节点对应同一个 window；这里也让它稳定，
          // 不然每次渲染都换一个 window，连接那一侧就认不出自己的对端了。
          node.contentWindow = frameWindow
          node.contentWindow.__element = element
          element.posted = node.contentWindow.__posted
        }
      }
      return element
    },
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const index = cursor++
      const instance = current.instance
      const key = current.key
      const { states } = instance
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (next) => {
        const value = typeof next === 'function' ? next(states[index]) : next
        // 与真 React 一致：同一个值（Object.is）不触发重渲染。
        // 少了这一条，组件里「渲染期构造函数/对象」就会被假世界放大成死循环。
        if (Object.is(value, states[index])) return
        states[index] = value
        if (instance.mounted) rerender(key)
      }]
    },
    useRef(initial) {
      const index = cursor++
      const { states } = current.instance
      if (!(index in states)) states[index] = { current: initial }
      return states[index]
    },
    useCallback(fn) { cursor++; return fn },
    useEffect(fn, deps) { pendingEffects.push({ index: cursor++, fn, deps }) },
    useLayoutEffect(fn, deps) { pendingEffects.push({ index: cursor++, fn, deps }) },
    useSyncExternalStore(subscribe, getSnapshot) {
      const index = cursor++
      const instance = current.instance
      const key = current.key
      const { states } = instance
      if (!(index in states)) states[index] = { value: getSnapshot(), unsubscribe: null }
      const slot = states[index]
      slot.value = getSnapshot()
      if (slot.unsubscribe === null) {
        slot.unsubscribe = subscribe(() => {
          const next = getSnapshot()
          // 与真 React 一致：快照没变（Object.is）就不重渲染。
          if (Object.is(next, slot.value)) return
          slot.value = next
          if (instance.mounted) rerender(key)
        })
      }
      return slot.value
    },
  }

  function attachRefs(tree) {
    if (!tree || typeof tree !== 'object') return
    if (tree.node && tree.props?.ref && typeof tree.props.ref === 'object') tree.props.ref.current = tree.node
    for (const child of tree.children ?? []) attachRefs(child)
  }

  function render(Component, props, key = Component.name || 'component') {
    if (Component) registry.set(key, Component)
    const instance = instanceFor(key)
    instance.renders = (instance.renders ?? 0) + 1
    if (instance.renders > 600) {
      throw new Error(`${key} 渲染了 ${instance.renders} 次还没收敛 —— 有 effect 在自我触发`)
    }
    const component = registry.get(key)
    if (!component) return null
    const previous = current
    instance.lastProps = props ?? instance.lastProps ?? {}
    current = { component, props: instance.lastProps, key, instance }
    cursor = 0
    pendingEffects = []
    let tree
    try { tree = current.component(props) } finally { current = previous }
    attachRefs(tree)
    const cleanups = []
    for (const { index, fn, deps } of pendingEffects) {
      const previous = instance.deps?.[index]
      // 与真 React 一致：依赖数组没变就不重跑 effect（也就不会跑上一次的 cleanup）。
      // 少了这一条，任何依赖数组上的 effect 都会被假世界变成每渲染必跑，
      // 于是一个「靠 cleanup 复位」的 effect 会退化成死循环 —— 那不是插件的毛病。
      const changed = deps === undefined
        || previous === undefined
        || deps.length !== previous.length
        || deps.some((dep, position) => !Object.is(dep, previous[position]))
      if (!changed) continue
      const old = instance.effects[index]
      if (typeof old === 'function') old()
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push({ index, cleanup })
      else delete instance.effects[index]
      instance.deps = instance.deps ?? []
      instance.deps[index] = deps
    }
    for (const { index, cleanup } of cleanups) instance.effects[index] = cleanup
    instance.mounted = true
    return tree
  }

  return { React, render, instances, frameWindow, disposeAll }
}

/* --------------------------------------------------------------- 假 DOM */

function makeWindow(name) {
  const listeners = new Map()
  const win = {
    __name: name,
    location: {
      origin: ORIGIN,
      href: `${ORIGIN}/`,
      protocol: 'http:',
      host: '127.0.0.1:63269',
    },
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: () => ({ matches: true }),
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    removeEventListener(type, handler) {
      const list = listeners.get(type)
      if (list) list.splice(list.indexOf(handler), 1)
    },
    __fire(type, event) {
      for (const handler of listeners.get(type) ?? []) handler(event)
    },
    setTimeout,
    clearTimeout,
    crypto: { getRandomValues: (array) => array.fill(7) },
    document: {
      head: { appendChild() {}, removeChild() {} },
      documentElement: { appendChild() {} },
      body: { appendChild() {}, removeChild() {} },
      addEventListener() {},
      removeEventListener() {},
      createElement: () => ({ setAttribute() {}, style: {}, textContent: '', appendChild() {} }),
      querySelector: () => null,
    },
  }
  win.window = win
  return win
}

/** 把两个 window 接成一条真的 postMessage 通道。 */
function connect(parent, frame) {
  const deliver = (target, source, message, targetOrigin) => {
    if (typeof targetOrigin === 'string' && targetOrigin !== ORIGIN) return
    queueMicrotask(() => {
      target.__fire('message', { origin: ORIGIN, source, data: message })
    })
  }
  // 跟真 window.postMessage 一个语义：在哪个 window 上调用，事件就进哪个 window，
  // 且 event.source 是发起方。面板发的消息是 `iframe.contentWindow.postMessage(...)`，
  // 所以那条路要落到 frame 上；桥发的 `window.parent.postMessage(...)` 落到 parent 上。
  parent.postMessage = (message, targetOrigin) => deliver(parent, frame, message, targetOrigin)
  frame.postMessage = (message, targetOrigin) => {
    frame.__posted.push(message)
    return deliver(frame, parent, message, targetOrigin)
  }
}

/* ------------------------------------------------------------------ 用例 */

test('端到端：面板 ↔ 画板页的桥，一次派活原样落到 archboard.call', async () => {
  const calls = []
  const settled = []
  // 画布侧的实现可以中途换掉：用来造「调用发出去了、画板永不回话」这种场景。
  let archboardImpl = null
  const archboard = {
    call: (tool, args) => {
      calls.push({ tool, args })
      return archboardImpl ? archboardImpl(tool, args) : { ok: true, id: 'e1' }
    },
  }

  const parent = makeWindow('parent')
  const frame = makeWindow('frame')
  frame.archboard = archboard
  frame.parent = parent
  connect(parent, frame)

  // 画板页：装桥。
  vm.runInContext(
    BRIDGE_SOURCE,
    vm.createContext({ window: frame, document: frame.document, Object, JSON, String, Date, console }),
  )

  // 页面：装面板。`fetch` 由测试驱动 —— 它就是 Host 的那一侧。
  let pendingClaim = null
  const fetched = []
  let claimCount = 0
  const fetchImpl = async (input, init) => {
    const url = String(input)
    fetched.push(url)
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (url.endsWith('/claim')) {
      claimCount += 1
      if (!pendingClaim) {
        // 真 Host 会长轮询挂住（最多 25s）。这里也必须让出**宏任务**：
        // 直接返回的话，面板的 claim→hello→claim 全是已解决的 promise，
        // 微任务队列永远排不完，测试自己的 setTimeout 轮询就没机会跑了。
        await new Promise((resolve) => setTimeout(resolve, 5))
        return jsonResponse({ ok: true, calls: [] })
      }
      const batch = pendingClaim
      pendingClaim = null
      return jsonResponse({ ok: true, calls: batch })
    }
    if (url.endsWith('/result')) {
      settled.push(body)
      return jsonResponse({ ok: true })
    }
    return jsonResponse({ ok: true })
  }
  // 面板那一侧在 VM 里拿到的 fetch 必须是**稳定**的这一个：
  // 直接把 parent.fetch 换成测试实现的话，VM 建好之后换的那次它看不见。
  parent.fetch = (input, init) => fetchImpl(input, init)

  const context = vm.createContext({
    window: parent,
    document: parent.document,
    Element: class Element {},
    crypto: parent.crypto,
    fetch: parent.fetch,
    ResizeObserver: class { observe() {} disconnect() {} },
    queueMicrotask,
    setTimeout,
    clearTimeout,
    console,
    Object, Array, String, Number, Date, Math, JSON, Symbol, Promise, Set, Map, Error,
  })
  let registered = null
  parent.__ModuleLoader__ = { load: (definition) => { registered = definition } }
  vm.runInContext(CLIENT_SOURCE, context)

  // 面板里的 iframe 就是上面这个 frame window —— 对端必须是同一个对象。
  frame.__posted = []
  const react = makeReact(frame)
  const plugin = registered.factory((name) => {
    assert.equal(name, 'react')
    return react.React
  })

  const slots = []
  plugin.apply({
    effect(fn) { fn(); return { dispose() {} } },
    locale: { register() {}, bind: () => (key) => key },
    slots: {
      inject(_owner, install) { install() },
      register(registration, component) { slots.push({ ...registration, component }); return { dispose() {} } },
    },
  })

  const find = (node, predicate) => {
    if (!node || typeof node !== 'object') return null
    if (predicate(node)) return node
    for (const child of node.children ?? []) {
      const found = find(child, predicate)
      if (found) return found
    }
    return null
  }

  // 打开面板：建连接、往 iframe 发握手。
  const triggerTree = react.render(
    slots.find((slot) => slot.id === 'boundless-trigger').component,
    { sessionId: SESSION_ID },
    'boundless-trigger',
  )
  find(triggerTree, (node) => node.type === 'button').props.onClick()

  const renderSheet = () => react.render(
    slots.find((slot) => slot.id === 'boundless-sheet').component,
    {},
    'boundless-sheet',
  )

  // 第一帧只是把 iframe 挂上去；地址要等画板页的 ready 回来才有。
  // 轮询有硬上限：这个假世界里的时间/微任务调度不必跟真浏览器一致，
  // 卡住时要用一句能读懂的断言收场，而不是把测试跑到 OOM。
  const renderSheetAppUrl = () => find(renderSheet(), (node) => node.type === 'iframe')?.props.src ?? ''
  const deadline = Date.now() + 3000
  let polls = 0
  let appUrl = renderSheetAppUrl()
  for (; !appUrl && polls < 120; polls += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    appUrl = renderSheetAppUrl()
  }

  const frameNode = find(renderSheet(), (node) => node.type === 'iframe')
  assert.ok(frameNode, '浮窗里应该有 iframe')
  assert.match(frameNode.props.src ?? '', /^\/plugins\/boundless\/app\/\?canvas=/, '握手走通后 iframe 才有地址')

  // 浮窗有自己的 effect 会重渲染；但稳定之后不该再自己转 ——
  // 一次「量位置 → setState → 又量位置」的自激循环会在这里露头。
  const sheetInstance = react.instances.get('boundless-sheet')
  const settledRenders = sheetInstance.renders
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.ok(
    sheetInstance.renders - settledRenders <= 3,
    `稳定后浮窗又重渲染了 ${sheetInstance.renders - settledRenders} 次，像是 effect 自激`,
  )

  // 派活：把一次调用交给正在长轮询的面板。
  pendingClaim = [{ callId: 'host-call-1', tool: 'create', args: { type: 'card', title: '网关' } }]
  while (calls.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  assert.deepEqual(calls, [{ tool: 'create', args: { type: 'card', title: '网关' } }],
    '这次调用必须原样落到画板的 window.archboard.call 上')

  // 回执要回到 Host。
  while (settled.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.equal(settled.length, 1, '画板执行完要把回执交回 Host')
  assert.equal(settled[0].callId, 'host-call-1')
  assert.equal(settled[0].ok, true)
  assert.deepEqual(settled[0].result, { ok: true, id: 'e1' })

  // 登记和领活都真的走过 Host 的 HTTP 路由，而不是只在自己人之间打转。
  assert.ok(fetched.some((url) => url.endsWith('/hello')), '握手通过后要向 Host 登记这块画布')
  assert.ok(claimCount >= 1, '登记完就要开始领活')

  /* ---- 收起再展开：收起只是藏起来 —— 同一个文档、同一条连接、不重新握手 ----
     收起 = 给浮窗加个 hidden 类（visibility:hidden），iframe 不卸载、地址不清空：
     「就绪」是插件的状态，不是浮窗开不开的状态。 */
  const triggerButton = () => find(
    react.render(slots.find((slot) => slot.id === 'boundless-trigger').component, { sessionId: SESSION_ID }, 'boundless-trigger'),
    (node) => node.type === 'button',
  )
  const postedHandshakes = () => frame.__posted.filter((m) => m.type === 'handshake').length
  const handshakesBefore = postedHandshakes()
  const appUrlBefore = renderSheetAppUrl()

  triggerButton().props.onClick() // 收起
  renderSheet()
  // 先播 170ms 的退出动画，然后才翻成 closed（hidden）。
  await new Promise((resolve) => setTimeout(resolve, 260))
  assert.equal(renderSheetAppUrl(), appUrlBefore, '收起不清地址：iframe 不重新导航、文档不换')
  const hiddenDialog = find(renderSheet(), (node) => node.props && node.props['data-boundless-sheet'] !== undefined)
  assert.match(String(hiddenDialog.props.className), /bl-sheet--hidden/, '收起只是加了 hidden 类')
  assert.ok(find(renderSheet(), (node) => node.type === 'iframe'), '收起不卸载 iframe')

  triggerButton().props.onClick() // 再展开
  renderSheet()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const shownDialog = find(renderSheet(), (node) => node.props && node.props['data-boundless-sheet'] !== undefined)
  assert.doesNotMatch(String(shownDialog.props.className), /bl-sheet--hidden/, '再展开就把 hidden 摘掉')
  assert.equal(renderSheetAppUrl(), appUrlBefore, '再展开还是原来那份文档')
  assert.equal(postedHandshakes(), handshakesBefore, '再展开不用重新握手：同一条连接一直活着')

  // 画板页自己重新加载（用户刷新、页面里的 reload）才是另一回事：iframe 的 load
  // 一响就得重新握手，否则新文档那边的桥会把每条 call 都当陌生消息丢掉。
  const reloadedFrame = () => find(renderSheet(), (node) => node.type === 'iframe')
  const beforeReload = postedHandshakes()
  reloadedFrame().props.onLoad?.()
  assert.ok(postedHandshakes() > beforeReload, 'iframe 重新加载后要重新握手')

  /* ---- 面板收着，派活照样跑完：收起不退订，回执照常交回 Host ---- */
  let callStarted = false
  let releaseCall = null
  archboardImpl = () => {
    callStarted = true
    return new Promise((resolve) => { releaseCall = resolve })
  }
  pendingClaim = [{ callId: 'host-call-2', tool: 'view', args: { fit: true } }]
  while (!callStarted && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(callStarted, '第二次派活要能落到画板上（说明重开后的连接是活的）')

  triggerButton().props.onClick() // 调用途中把面板收起
  renderSheet()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(
    settled.filter((entry) => entry.callId === 'host-call-2').length, 0,
    '收起面板不打断正在跑的调用',
  )
  releaseCall({ ok: true, result: { fits: true } }) // 画板这时才回话
  while (settled.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const finished = settled.find((entry) => entry.callId === 'host-call-2')
  assert.ok(finished, '面板收着时，画板的回话也要能交回 Host')
  assert.equal(finished.ok, true, '面板收着不影响这次调用的结果')

  /* ---- iframe 重新加载（或重连）时，挂着的调用必须当场落地 ----
     不落地的话 runCall 永远停在 await 上：画板的真结果没人接，Agent 只能干等
     Host 的 60s 超时。 */
  const stranded = settled.find((entry) => entry.callId === 'host-call-2')
  assert.ok(stranded, '上面那条已落地的回执还在')
  let call3Started = false
  archboardImpl = () => { call3Started = true; return new Promise(() => {}) } // 永不回话
  pendingClaim = [{ callId: 'host-call-3', tool: 'view', args: { fit: true } }]
  while (!call3Started && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(call3Started, '第三次派活要能落到画板上（面板收着也能派活）')
  reloadedFrame().props.onLoad?.() // 画板页重新加载 → 重新握手 → 挂着的调用当场落地
  while (settled.length < 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const aborted = settled.find((entry) => entry.callId === 'host-call-3')
  assert.ok(aborted, '画板页重新加载时，挂着的调用必须立刻交一份回执，不能悬着')
  assert.equal(aborted.ok, false)
  assert.match(aborted.error, /重新加载/, `回执要说清原因，实际是：${aborted.error}`)

  // 收尾：跑一遍 cleanup，让面板 dispose —— 否则 claim 长轮询会活过测试结束，
  // 测试进程里就会冒出「测试结束后还有异步活动」的报错。
  react.disposeAll()
})

/** 造一个 fetch Response 替身：面板只用到 ok / status / text()。 */
function jsonResponse(body) {
  const raw = JSON.stringify(body)
  return {
    ok: true,
    status: 200,
    async text() { return raw },
  }
}

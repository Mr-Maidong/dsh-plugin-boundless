/**
 * dsh-plugin-boundless 的浏览器侧。
 *
 * 两件事：
 *   1. 会话页头一枚「画板」芯片 —— 形制照 ui-session-panel 的 SessionPanelToggle
 *      （28px 方、ghost、悬停浮底、展开停在悬停底色），提示气泡照 ui-primitives 的 Tooltip；
 *   2. 点开之后，从聊天列顶部下滑展开一块浮窗，里面装的是无边画板本身（iframe，
 *      由 Host 的 /plugins/boundless/app/ 提供）。
 *
 * 为什么是浮窗 + iframe，而不是把画板重写成 React 组件：见 Host 侧 src/assets.js
 * 顶部的说明（画板是 400KB 手写 DOM 渲染器，重写等于换一个工具）。这一层只负责
 * 把它装进 DSH —— 按钮、展开、桥、状态显示。
 *
 * 「就绪」跟浮窗开不开无关：插件一进会话就把 iframe 建好、跟 Host 握手登记，
 * 浮窗只是盖在它上面的一张帘子（收起 = 藏起来，不卸载、不断连接）。所以不点开
 * 面板也是就绪状态，Agent 的 canvas_* 工具照常能画；画板把工程存在 IndexedDB 里。
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-boundless',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = React
    const h = React.createElement

    const NS = 'boundless.ui'
    const API = '/api/boundless'

    /* ------------------------------------------------------------------ 文案 */

    const DICT = {
      zh: {
        tab: '画板',
        tabShow: '打开无边画板',
        tabHide: '收起无边画板',
        title: '无边画板',
        fit: '适应窗口',
        props: '属性',
        layers: '图层',
        exporting: '导出中…',
        statusHandshake: '正在连接画板…',
        statusReady: '就绪',
        statusBusy: 'Agent 正在改画布',
        retry: '重试',
        health: '画板目录',
        fitFailed: '适应窗口失败',
        bridgeDown: '画板没有回话',
        bridgeDownHint: '检查 /plugins/boundless/health：appRoot 要指向画板目录（含 index.html、app.js、app.css）。',
        frameTitle: '无边画板画布',
        exportDone: '已导出 PNG',
        exportFailed: '导出失败',
      },
      en: {
        tab: 'Canvas',
        tabShow: 'Open the Boundless canvas',
        tabHide: 'Hide the Boundless canvas',
        title: 'Boundless',
        fit: 'Fit',
        props: 'Properties',
        layers: 'Layers',
        exporting: 'Exporting…',
        statusHandshake: 'Connecting to the canvas…',
        statusReady: 'Ready',
        statusBusy: 'The agent is editing the canvas',
        retry: 'Retry',
        health: 'Canvas folder',
        fitFailed: 'Fit failed',
        bridgeDown: 'The canvas did not answer',
        bridgeDownHint: 'Check /plugins/boundless/health: appRoot must point at the drawing app (index.html, app.js, app.css).',
        frameTitle: 'Boundless canvas',
        exportDone: 'Exported PNG',
        exportFailed: 'Export failed',
      },
    }

    /* ------------------------------------------------------------------ 工具 */

    function randomId(prefix) {
      const bytes = new Uint8Array(8)
      crypto.getRandomValues(bytes)
      return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
    }

    /** 提示文案：有原因就「标签：原因」，没有原因就只留标签，不重复。 */
    function joinReason(label, reason) {
      const detail = String(reason ?? '').trim()
      return detail && detail !== label ? `${label}：${detail}` : label
    }

    /** 与 Host 的 JSON 约定：成功 `{ok:true,...}`，失败抛带 code 的 Error。 */
    async function request(path, init) {
      const response = await fetch(path, {
        credentials: 'same-origin',
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
      })
      const raw = await response.text().catch(() => '')
      let body = null
      try {
        body = raw.trim() ? JSON.parse(raw) : null
      } catch {
        body = null
      }
      if (!response.ok || body?.ok === false) {
        const detail = raw.trim() ? raw.trim().slice(0, 200) : `HTTP ${response.status}`
        const error = new Error(body?.error?.message ?? detail)
        error.code = body?.error?.code ?? 'http-error'
        throw error
      }
      return body ?? {}
    }

    /* ------------------------------------------------------------ 画布连接 */

    const CLAIM_WAIT_MS = 25_000
    const HANDSHAKE_TIMEOUT_MS = 20_000
    const CALL_TIMEOUT_MS = 60_000

    /**
     * 一块画布的连接：iframe 握手 + 长轮询取活 + 交回执。
     * 与 Host 侧的 src/mailbox.js 对齐，是同一个协议的浏览器半边。
     */
    class CanvasLink {
      constructor({ frame, sessionId, canvasId, onState, onExport }) {
        this.frame = frame
        // 跟谁说话、认谁说的话，都得用这个 iframe 的 window：
        // `event.source` 是 window，不是 iframe 元素 —— 拿 `frame.contentWindow`
        // 跟它比，比出来永远是 undefined，桥回的每条消息都会被自己挡掉。
        this.target = frame?.contentWindow ?? null
        this.sessionId = sessionId
        this.canvasId = canvasId ?? randomId('canvas')
        this.nonce = randomId('n')
        this.onState = onState ?? (() => {})
        this.onExport = onExport ?? null
        this.ready = false
        this.disposed = false
        this.handled = new Set()
        this.inFlight = new Map()
        this.polls = 0
        this.errors = 0
        this.onMessage = (event) => this.receive(event)
        window.addEventListener('message', this.onMessage)
      }

      post(message) {
        // `channel` 不能省：画板页里的桥用它筛消息，不认的消息一律不理。
        this.target?.postMessage(
          { channel: 'boundless', ...message, nonce: this.nonce },
          window.location.origin,
        )
      }

      receive(event) {
        if (this.disposed) return
        if (event.origin !== window.location.origin) return
        if (event.source !== this.target) return
        const data = event.data
        if (!data || typeof data !== 'object' || data.channel !== 'boundless') return
        if (data.nonce !== this.nonce) return

        if (data.type === 'ready') {
          this.ready = true
          this.onState({ phase: 'ready' })
          return
        }
        if (data.type === 'escape') {
          this.onState({ phase: 'escape' })
          return
        }
        // 图层栏：画板自己就有这个开关（⌘\ 与 ⌘K 都在用 body.layers-open），所以真相
        // 在画板那边 —— 桥把状态报回来，面板那颗按钮只跟着亮/灭，不自己记账。
        if (data.type === 'layers') {
          this.onState({ layersOpen: data.open === true })
          return
        }
        // 选中态：桥盯的是画板 DOM 上的 .el.selected / .arrow-line.sel，选区一变就报。
        // 面板据此自动开合属性面板（有选中弹出、取消选中隐藏）。
        if (data.type === 'selection') {
          const ids = Array.isArray(data.ids) ? data.ids.map(String) : []
          this.onState({ selectionIds: ids })
          return
        }
        // 顶栏最右侧那颗「导出 PNG」是桥放进画板那一行里的（见 src/client/frame-bridge.js），
        // 点了只把消息转过来：真正导出的是这里，和 canvas_export 走同一套。
        if (data.type === 'export') {
          if (this.onExport) this.onExport()
          return
        }
        if (data.type === 'result') {
          const waiter = this.inFlight.get(data.callId)
          if (!waiter) return
          this.inFlight.delete(data.callId)
          clearTimeout(waiter.timer)
          waiter.resolve({ ok: data.ok !== false, result: data.result, error: data.error })
        }
      }

      async waitReady(timeoutMs = HANDSHAKE_TIMEOUT_MS) {
        this.post({ type: 'handshake' })
        const deadline = Date.now() + timeoutMs
        while (!this.ready) {
          if (this.disposed) throw new Error('panel closed')
          if (Date.now() > deadline) throw new Error('画板页面没有回话')
          await new Promise((resolve) => setTimeout(resolve, 150))
          this.post({ type: 'handshake' })
        }
        return true
      }

      /** 在 iframe 里跑一个画布动作。 */
      async run(tool, args, timeoutMs = CALL_TIMEOUT_MS) {
        const callId = randomId('call')
        const promise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.inFlight.delete(callId)
            reject(new Error(`画布 ${tool} 超时未回话`))
          }, timeoutMs)
          this.inFlight.set(callId, { resolve, reject, timer })
        })
        this.post({ type: 'call', callId, tool, args: args ?? {} })
        return await promise
      }

      async start() {
        this.onState({ phase: 'handshake' })
        await this.waitReady()
        await request(`${API}/hello`, {
          method: 'POST',
          body: JSON.stringify({ sessionId: this.sessionId, canvasId: this.canvasId }),
        })
        this.onState({ phase: 'idle' })
        this.loop()
        return this
      }

      async loop() {
        while (!this.disposed) {
          try {
            const body = await request(`${API}/claim`, {
              method: 'POST',
              body: JSON.stringify({ sessionId: this.sessionId, canvasId: this.canvasId, waitMs: CLAIM_WAIT_MS }),
            })
            this.polls += 1
            this.errors = 0
            const calls = body.calls ?? []
            for (const call of calls) {
              if (!call || typeof call.callId !== 'string') continue
              // 同一批活可能被重复投递（面板重连、Host 重试）。callId 是唯一编号，
              // 见过的一律跳过 —— 不然画板会把同一个元素画两遍。
              if (this.handled.has(call.callId)) continue
              this.handled.add(call.callId)
              // 只留最近 1000 条：整体 clear 会把刚做过的活重新放行，等于让画板画第二遍。
              if (this.handled.size > 1000) {
                let excess = this.handled.size - 1000
                for (const seen of this.handled) {
                  this.handled.delete(seen)
                  if (--excess <= 0) break
                }
              }
              await this.runCall(call)
            }
            // 心跳：让 Host 知道这块画布还活着，claim 空转也算。
            if (calls.length === 0) {
              await request(`${API}/hello`, {
                method: 'POST',
                body: JSON.stringify({ sessionId: this.sessionId, canvasId: this.canvasId }),
              }).catch(() => {})
            } else {
              this.onState({ phase: 'idle' })
            }
          } catch (error) {
            if (this.disposed) return
            this.errors += 1
            this.onState({ phase: 'error', message: error.message })
            const wait = Math.min(400 * 2 ** Math.min(this.errors, 4), 3000)
            await new Promise((resolve) => setTimeout(resolve, wait))
          }
        }
      }

      async runCall(call) {
        if (!call || typeof call.callId !== 'string') return
        this.onState({ phase: 'busy', tool: call.tool })
        let payload
        try {
          const outcome = await this.run(call.tool, call.args)
          payload = outcome.ok
            ? { callId: call.callId, ok: true, result: outcome.result }
            : {
              callId: call.callId,
              ok: false,
              error: outcome.error?.message ?? `${call.tool} 执行失败`,
              code: outcome.error?.code,
            }
        } catch (error) {
          payload = { callId: call.callId, ok: false, error: error.message, code: error.code ?? 'bridge_error' }
        }
        try {
          await request(`${API}/result`, {
            method: 'POST',
            body: JSON.stringify({ ...payload, canvasId: this.canvasId }),
          })
        } catch (error) {
          this.onState({ phase: 'error', message: `回执没交上：${error.message}` })
        }
      }

      /**
       * 挂着的调用全部当场落地，并说清为什么。面板收起、画板页重新加载，
       * 都会让 iframe 里那份画板的回话再也没人接（receive 找不到 waiter 就丢掉），
       * 不落地的话调用方会一直停在 await 上，只能干等 Host 的超时。
       */
      abortInflight(reason) {
        for (const [, waiter] of this.inFlight) {
          clearTimeout(waiter.timer)
          waiter.reject(new Error(reason))
        }
        this.inFlight.clear()
      }

      /**
       * iframe 里重新加载出一份**新的**画板页之后重新握手。它那边的 nonce 归零，
       * 我们这边的 `ready` 也必须跟着复位 —— 否则桥会把之后每条 call 都当陌生
       * 消息丢掉，而 loop() 还在发心跳，表面上「画布一直在线」。
       */
      rehandshake() {
        if (this.disposed) return
        this.ready = false
        this.abortInflight('画板页面重新加载了，这次调用没有回话')
        this.waitReady().catch(() => {})
      }

      dispose() {
        if (this.disposed) return
        this.disposed = true
        window.removeEventListener('message', this.onMessage)
        this.abortInflight('画板连接断了，这次调用没有回话')
        this.ready = false
        try {
          void fetch(`${API}/bye`, {
            method: 'POST',
            keepalive: true,
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: this.sessionId, canvasId: this.canvasId }),
          })
        } catch {
          // 卸页面时 fetch 被拒是正常的；Host 侧还有心跳过期兜底。
        }
      }
    }

    /* ----------------------------------------------------------- 模块级 store */

    /**
     * 触发器和浮窗注册在两个不同的 slot（会话页头 / 全局浮层），所以共用这份
     * 模块级小 store：开关状态、触发器锚点、以及浮窗需要的会话上下文。
     */
    const sheetStore = {
      listeners: new Set(),
      anchor: null,
    }

    let sheetSnapshot = { open: false, sessionId: null }

    function commitSheet(patch) {
      sheetSnapshot = { ...sheetSnapshot, ...patch }
      for (const listener of sheetStore.listeners) listener()
    }

    function setSheetOpen(next) {
      if (sheetSnapshot.open === next) return
      commitSheet({ open: next })
    }

    function useSheet() {
      return useSyncExternalStore(
        (listener) => {
          sheetStore.listeners.add(listener)
          return () => sheetStore.listeners.delete(listener)
        },
        () => sheetSnapshot,
      )
    }

    /* ------------------------------------------------------------- 贴边计算 */

    /**
     * 工具提示贴边：照抄 ui-primitives 的 tooltip-placement —— 优先请求的那一边，
     * 放不下就翻到对面，再退到垂直方向；四边都放不下就用视口夹住的结果。
     */
    function placeTooltip(input) {
      const { anchor, viewportWidth, viewportHeight, side, gap } = input
      const margin = 12
      const width = Math.min(input.width, Math.max(0, viewportWidth - margin * 2))
      const height = Math.min(input.height, Math.max(0, viewportHeight - margin * 2))
      const clampX = (x) => Math.max(margin, Math.min(x, viewportWidth - margin - width))
      const clampY = (y) => Math.max(margin, Math.min(y, viewportHeight - margin - height))
      const horizontal = side === 'right' || side === 'left'
      const opposite = { right: 'left', left: 'right', top: 'bottom', bottom: 'top' }[side]
      // 上下两个方向都对齐锚点中线。写成一个恒真的三元表达式只会让人以为它还会退化到左对齐。
      const centerX = clampX((anchor.left + anchor.right - width) / 2)
      const positions = {
        right: { left: anchor.right + 10, top: clampY((anchor.top + anchor.bottom - height) / 2) },
        left: { left: anchor.left - 10 - width, top: clampY((anchor.top + anchor.bottom - height) / 2) },
        bottom: { left: centerX, top: anchor.bottom + gap },
        top: { left: centerX, top: anchor.top - gap - height },
      }
      const candidates = [side, opposite].concat(horizontal ? ['bottom', 'top'] : ['right', 'left'])
      const chosen = candidates.find((candidate) => {
        const spot = positions[candidate]
        return spot.left >= margin && spot.top >= margin
          && spot.left + width <= viewportWidth - margin && spot.top + height <= viewportHeight - margin
      })
      if (chosen) return { ...positions[chosen], side: chosen, width, height }
      const fallback = positions[side]
      return { left: clampX(fallback.left), top: clampY(fallback.top), side, width, height }
    }

    /**
     * 浮窗几何：从会话标题栏下沿往下展开，**宽度 = 聊天区宽度，左右各留 12px**。
     *
     * 「聊天区」取 `[data-conversation-region="chat"]`（会话列里那块 `.body`，宽度就是
     * 会话列的整宽）。以前量的是 `[data-conversation-tabs]` 的父元素（表头里那条标签
     * 台）—— 它带 20/28px 的内边距，比会话列窄、左右也对不齐；旧版还封顶 1280、
     * 最少 320，更不是「聊天区左右各 8px」。
     */
    function measureSheetRect() {
      const vw = window.innerWidth
      const vh = window.innerHeight
      const inset = 12
      const chat = document.querySelector('[data-conversation-region="chat"]')?.getBoundingClientRect?.() ?? null
      const tabsRow = document.querySelector('[data-conversation-tabs]')?.parentElement ?? null
      const row = tabsRow?.getBoundingClientRect() ?? null
      const column = chat && chat.width > 0 ? chat : null
      const trigger = sheetStore.anchor?.() ?? null
      // 不再封顶、不再居中留白：左右就是各 12px（没有聊天区可量时才退回窗口）。
      const width = Math.max(0, (column ? column.width : vw) - inset * 2)
      const left = (column ? column.left : 0) + inset
      const topBase = column ? column.top : row ? row.bottom : trigger ? trigger.bottom : 96
      const top = topBase + 8
      // 顶栏贴在视口底下方时 available 会是负数，负高度是无效声明 —— 先夹到 0。
      const available = Math.max(0, vh - top - inset)
      // 先按窗口比例封顶，再夹进可用高度，最后才谈最小高 —— 反过来的话，
      // 窗口极矮时 240 会把浮窗底边顶出视口。
      const height = Math.max(Math.min(240, available), Math.min(Math.round(vh * 0.72), available))
      return { left, top, width, height }
    }

    /* ---------------------------------------------------------------- 图标 */

    /**
     * 页头按钮的记号：画板的一块 45° 板，右下角斜切下去 —— 与插件图标同一份画。
     * 走描边而不是填充：面板顶栏和画板自己的工具栏同处一行，那一整排都是描边图标。
     */
    function BoardGlyph({ size = 16 } = {}) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2.2, strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('path', {
        d: 'M2.77 14.74L14.19 3.33A3.12 3.12 0 0 1 18.61 3.33L20.77 5.49A1.52 1.52 0 0 1 20.77 7.63L7.32 21.09A1.76 1.76 0 0 1 6.07 21.60L3.76 21.60A1.36 1.36 0 0 1 2.40 20.24L2.40 15.65A1.28 1.28 0 0 1 2.77 14.74Z',
      }),
      h('path', {
        d: 'M21.60 14.55L21.60 19.84A1.76 1.76 0 0 1 19.84 21.60L11.66 21.60A0.72 0.72 0 0 1 11.15 20.37L18.32 13.20A1.92 1.92 0 0 1 21.60 14.55Z',
      }))
    }

    /** 顶栏那几颗图标按钮共用的外壳：16px、1.4 描边、随文字色。 */
    function glyphSvg(...children) {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      }, ...children)
    }

    /** 适应窗口：四个角框 + 里面一块内容 —— 和画板自己「缩放到全部内容」那颗同一画法。 */
    function FitGlyph() {
      return glyphSvg(
        h('path', { d: 'M6 2.4H3.4A1 1 0 0 0 2.4 3.4V6' }),
        h('path', { d: 'M10 2.4h2.6A1 1 0 0 1 13.6 3.4V6' }),
        h('path', { d: 'M13.6 10v2.6A1 1 0 0 1 12.6 13.6H10' }),
        h('path', { d: 'M6 13.6H3.4A1 1 0 0 1 2.4 12.6V10' }),
        h('rect', { x: 5.2, y: 5.2, width: 5.6, height: 5.6, rx: 1.2 }))
    }

    // 导出那颗图标不在这儿：它跟着按钮一起搬进了画板顶栏最右侧那一组，
    // 画法一字不差地抄在 src/client/frame-bridge.js 的 EXPORT_ICON 里。
    /** 图层栏：一块板 + 一道左侧分隔（和画板自己「图层」那颗提示图标同一画法）。 */
    function LayersGlyph() {
      return glyphSvg(
        h('rect', { x: 2.2, y: 3, width: 11.6, height: 10, rx: 1.6 }),
        h('path', { d: 'M6.4 3v10' }))
    }

    /** 属性：两根滑杆（线 + 实心滑钮）—— 「可调整的东西」的通用画法。
     *  原来是三根滑杆、滑钮是 r=2 的描边圈：三行间距 3.6，圈径 4，滑钮上下相压、
     *  横线又从圈里穿过去，16px 下糊成一团。现在减成两根、滑钮做实心，一眼认得出来。 */
    function PropsGlyph() {
      const knob = (cx, cy) => h('circle', { cx, cy, r: 1.7, fill: 'currentColor', stroke: 'none' })
      return glyphSvg(
        h('path', { d: 'M2.6 5.4h10.8' }), knob(10.2, 5.4),
        h('path', { d: 'M2.6 10.6h10.8' }), knob(5.8, 10.6))
    }

    function ExternalGlyph() {
      return h('svg', {
        width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('path', { d: 'M6.6 3.4H4.2A1.8 1.8 0 0 0 2.4 5.2v6.6a1.8 1.8 0 0 0 1.8 1.8h6.6a1.8 1.8 0 0 0 1.8-1.8v-2.4' }),
      h('path', { d: 'M9.8 2.6h3.6v3.6M13.1 2.9 8 8' }))
    }

    /* ------------------------------------------------------------ 页头触发器 */

    /**
     * 页头图标按钮 + 工具提示：形制照 ui-session-panel 的 SessionPanelToggle
     * （共享 Button 的 size=sm + ghost：28px 方、--dsw-radius-sm 圆角、无边框，
     * 默认透明 + --dsw-alias-label-secondary，悬停换 hover 底色，展开时停在
     * 悬停底色并转成主文字色）。动态插件没法 import 别的包的 Button，所以这里
     * 原样复制同一组声明。
     */
    function CanvasTrigger(props) {
      const t = tRef.current
      const { open } = useSheet()
      const ref = useRef(null)
      const bubbleRef = useRef(null)
      const [tipOpen, setTipOpen] = useState(false)
      const timerRef = useRef(null)
      const hoverRef = useRef(false)
      const focusRef = useRef(false)
      const label = open ? t('tabHide') : t('tabShow')

      // 浮窗在全局浮层里拿不到会话 props，由触发器把会话 id 与锚点交给它。
      useEffect(() => {
        commitSheet({ sessionId: props.sessionId ?? null })
        sheetStore.anchor = () => ref.current?.getBoundingClientRect() ?? null
        return () => {
          sheetStore.anchor = null
        }
      }, [props.sessionId])

      const cancelTip = useCallback(() => {
        if (timerRef.current === null) return
        clearTimeout(timerRef.current)
        timerRef.current = null
      }, [])

      const hideTip = useCallback(() => {
        cancelTip()
        if (hoverRef.current || focusRef.current) return
        setTipOpen(false)
      }, [cancelTip])

      const showTipAfter = useCallback((delay) => {
        cancelTip()
        if (delay <= 0) {
          setTipOpen(true)
          return
        }
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          setTipOpen(true)
        }, delay)
      }, [cancelTip])

      useEffect(() => cancelTip, [cancelTip])

      useLayoutEffect(() => {
        if (!tipOpen) return undefined
        const anchor = ref.current
        const bubble = bubbleRef.current
        if (anchor === null || bubble === null) return undefined
        const place = () => {
          const a = anchor.getBoundingClientRect()
          const b = bubble.getBoundingClientRect()
          const spot = placeTooltip({
            anchor: a,
            width: b.width,
            height: b.height,
            viewportWidth: window.innerWidth,
            viewportHeight: window.innerHeight,
            side: 'bottom',
            gap: 8,
          })
          const horizontal = spot.side === 'right' || spot.side === 'left'
          const offsetX = horizontal ? 0 : spot.width / 2
          const offsetY = horizontal ? spot.height / 2 : spot.side === 'top' ? spot.height : 0
          bubble.dataset.side = spot.side
          bubble.style.left = `${spot.left + offsetX}px`
          bubble.style.top = `${spot.top + offsetY}px`
          bubble.style.visibility = 'visible'
        }
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        const observer = new ResizeObserver(place)
        observer.observe(bubble)
        return () => {
          observer.disconnect()
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
        }
      }, [tipOpen])

      const button = h('button', {
        type: 'button',
        ref,
        className: 'bl-headBtn',
        'data-boundless-trigger': '',
        'aria-haspopup': 'dialog',
        'aria-expanded': open ? 'true' : 'false',
        'aria-label': label,
        onClick: () => {
          cancelTip()
          hoverRef.current = false
          focusRef.current = false
          setTipOpen(false)
          setSheetOpen(!open)
        },
        onPointerEnter: (event) => {
          if (event.pointerType === 'touch') return
          if (event.pointerType === 'mouse' && !window.matchMedia('(any-hover: hover)').matches) return
          hoverRef.current = true
          showTipAfter(500)
        },
        onPointerLeave: () => {
          hoverRef.current = false
          hideTip()
        },
        onFocus: () => {
          if (lastPointerKind !== null) return
          focusRef.current = true
          showTipAfter(0)
        },
        onBlur: () => {
          focusRef.current = false
          hideTip()
        },
      }, h('span', { className: 'bl-headBtnGlyph' }, h(BoardGlyph, { size: 16 })))

      // 始终同一层结构：气泡出现/消失不能让按钮重新挂载，否则聚焦会被打断。
      return h(React.Fragment, null,
        button,
        tipOpen
          ? h('span', {
            ref: bubbleRef,
            className: 'bl-tip',
            role: 'tooltip',
            'data-side': 'bottom',
            style: { visibility: 'hidden' },
          }, h('span', { className: 'bl-tipLabel' }, label))
          : null)
    }

    /**
     * 指针/键盘模态：照 ui-primitives 的 input-modality 思路记最后一次输入。
     * 工具提示只在非触屏 hover、或键盘走到这里时弹；刚用鼠标点过的聚焦不弹。
     */
    let lastPointerKind = null
    window.addEventListener('pointerdown', (event) => { lastPointerKind = event.pointerType }, true)
    window.addEventListener('keydown', () => { lastPointerKind = null }, true)

    /* ---------------------------------------------------------------- 浮窗 */

    /**
     * 浮窗的第二屏：一块黑底 iframe，装的就是无边画板。
     * 状态条说明「画板连上没有 / Agent 有没有在改」，因为画布是异步的，
     * 用户看不到 Host 那边的等待。
     */
    function CanvasSheet(props) {
      const t = tRef.current
      const { open, sessionId } = useSheet()
      const [phase, setPhase] = useState('closed')
      const [rect, setRect] = useState(null)
      const [link, setLink] = useState(null)
      const [state, setState] = useState({ phase: 'handshake' })
      const [notice, setNotice] = useState(null)
      const [busy, setBusy] = useState('')
      const [propsOpen, setPropsOpen] = useState(false)
      const [nonce, setNonce] = useState(0)
      const [appUrl, setAppUrl] = useState('')
      // DSH 的明暗：画板自己只有暗色 palette，所以这个要经桥转达给它（见配的注入样式）。
      //
      // 首选这个 slot 的 standard prop `useTheme`：ui-theme 通过 slots.provideRoot 把
      // 主题钩子发给每一个 slot 组件，DSH 自己的界面读的也是它 —— 注册时不知道它什么
      // 时候就绪，交给 DSH 的 slot 渲染去保证顺序（插件 inject 里也硬依赖了 theme）。
      // 模块里的 themeStore（apply 里读 ctx.get('theme') + theme/change）是退路：单测、
      // 或者宿主没发这个 prop 的时候照样拿得到明暗。
      const storedTheme = useSyncExternalStore(subscribeTheme, snapshotTheme)
      const slotTheme = typeof props?.useTheme === 'function' ? props.useTheme(selectColorScheme) : null
      const theme = slotTheme === 'light' || slotTheme === 'dark' ? slotTheme : storedTheme
      // 顶栏那几颗图标按钮的气泡。DSH 这侧没有画板那套 `data-tip` 机制，所以自带一个：
      // 悬停 200ms 才出、聚焦立刻出（和画板里那个气泡一个节奏），配色用 DSH 自己的
      // tooltip token，深浅色自动跟着走。
      const [tip, setTip] = useState(null)
      const tipTimerRef = useRef(0)
      const hideTip = useCallback(() => {
        if (tipTimerRef.current) { clearTimeout(tipTimerRef.current); tipTimerRef.current = 0 }
        setTip(null)
      }, [])
      const showTip = useCallback((text, node, delay) => {
        if (tipTimerRef.current) { clearTimeout(tipTimerRef.current); tipTimerRef.current = 0 }
        const place = () => {
          if (!node || typeof node.getBoundingClientRect !== 'function') return
          const rect = node.getBoundingClientRect()
          // 气泡 translateX(-50%) 居中，左右各留 70px 的余量，贴着边也不被切掉。
          const half = 70
          const x = Math.min(Math.max(rect.left + rect.width / 2, half), Math.max(half, window.innerWidth - half))
          setTip({ text, x, y: rect.bottom + 8 })
        }
        if (delay) tipTimerRef.current = setTimeout(place, 200)
        else place()
      }, [])
      const tipProps = (text) => ({
        'data-tip': text,
        onMouseEnter: (event) => showTip(text, event.currentTarget, true),
        onMouseLeave: hideTip,
        onFocus: (event) => showTip(text, event.currentTarget, false),
        onBlur: hideTip,
      })
      const sheetRef = useRef(null)
      const frameRef = useRef(null)
      const headRef = useRef(null)
      const headWidthRef = useRef(0)
      const phaseRef = useRef('closed')
      const linkRef = useRef(null)
      // 画板顶栏那颗「导出 PNG」点下来时要调的那份导出流程（定在下面，见 frameExport）。
      const exportRef = useRef(null)
      // 上一次看到的选区（排序后的 id 串）。只在「选区变了」时自动开合属性面板，
      // 这样用户手动点顶栏「属性」按钮关掉之后，不会被同一次选中再弹回来。
      const selectionKeyRef = useRef(null)

      // 收起时先播 170ms 的退出动画，再翻成 closed（只是藏起来，不卸载）；open 一变就重排。
      // 顺带把还挂着的气泡收掉。收起不动画板里的状态（属性面板开着就开着），
      // 藏起来的只是这块浮窗。
      useEffect(() => {
        if (!open) hideTip()
        if (open) {
          phaseRef.current = 'open'
          setPhase('open')
          return undefined
        }
        if (phaseRef.current === 'closed') return undefined
        phaseRef.current = 'closing'
        setPhase('closing')
        const timer = setTimeout(() => {
          phaseRef.current = 'closed'
          setPhase('closed')
        }, 170)
        return () => clearTimeout(timer)
      }, [open, hideTip])

      // 几何：收起时也量 —— iframe 一直在 DOM 里（见下面的连接与渲染），尺寸得是真的，
      // 不然藏着的时候是一块 0×0 的画板。这样点开的那一下也不用再等测量 / 重排。
      useEffect(() => {
        // 实测结果按字段比一次再落库：每次都塞一个新对象进去的话，React 永远
        // 认不出「没变」，这个 effect 会把组件推进无限重渲染。
        const measure = () => {
          const next = measureSheetRect()
          setRect((current) => (current
            && current.left === next.left && current.top === next.top
            && current.width === next.width && current.height === next.height
            ? current
            : next))
        }
        measure()
        window.addEventListener('resize', measure)
        // 会话列自己也会变宽 / 移位（收起侧栏、开合右侧面板）：盯住聊天区的大小。
        let observer = null
        const chat = document.querySelector('[data-conversation-region="chat"]')
        if (chat && typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(measure)
          observer.observe(chat)
        }
        return () => {
          window.removeEventListener('resize', measure)
          observer?.disconnect()
        }
      }, [])

      // 只剩 Esc 收起（在画板里按 Esc 时由桥转回来）。
      //
      // 以前这里还挂着一条「点面板外面就收起」：面板是压在会话区上的浮层，
      // 人正对着画板干活、随手点一下对话就把面板收掉，等于每次都要重开一次。
      // 要收就点顶栏的 ×、再点一下页头按钮、或者按 Esc —— 都得是明确动作。
      useEffect(() => {
        if (!open) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          setSheetOpen(false)
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [open])

      // 连接：插件一拿到 sessionId 就连上（iframe 一直在 DOM 里，不等浮窗展开）——
      // 握手、登记、取活都在这一条 effect 里。收起浮窗只是把它藏起来，连接不断；
      // 所以「就绪」是插件的状态，不是浮窗的状态，再点开也不用重新握手。
      useEffect(() => {
        if (!sessionId) {
          setState({ phase: 'error', message: '这个会话还没有 id，画板没法登记' })
          return undefined
        }
        const frame = frameRef.current
        if (!frame) return undefined
        let alive = true
        const instance = new CanvasLink({
          frame,
          sessionId,
          onState: (next) => {
            if (!alive) return
            if (next.phase === 'escape') {
              setSheetOpen(false)
              return
            }
            // 选中元素 → 自动弹出属性面板；取消选中（选区变空）→ 自动隐藏。
            // 选区从一个元素换到另一个时保持开着（count > 0）。
            if (Array.isArray(next.selectionIds)) {
              const key = [...next.selectionIds].sort().join('|')
              if (key !== selectionKeyRef.current) {
                selectionKeyRef.current = key
                setPropsOpen(next.selectionIds.length > 0)
              }
            }
            setState((previous) => ({ ...previous, ...next }))
          },
          // 桥把画板顶栏那颗「导出 PNG」的点击转过来（那颗按钮在画板那一行里，
          // 见 src/client/frame-bridge.js）。走 ref 是为了拿到最新的那一份
          // frameExport —— 建连这个 effect 比它先定义，直接闭包会拿到旧的。
          onExport: () => exportRef.current?.(),
        })
        linkRef.current = instance
        setLink(instance)
        setAppUrl(`/plugins/boundless/app/?canvas=${encodeURIComponent(instance.canvasId)}`)
        instance.start().catch((error) => {
          if (!alive) return
          setState({ phase: 'error', message: error.message })
        })
        return () => {
          alive = false
          instance.dispose()
          if (linkRef.current === instance) linkRef.current = null
          setLink(null)
        }
      }, [sessionId, nonce])

      const refresh = useCallback(() => {
        setNotice(null)
        setState({ phase: 'handshake' })
        setNonce((value) => value + 1)
      }, [])

      const frameFit = useCallback(async () => {
        if (!link) return
        try {
          const outcome = await link.run('view', { fit: true })
          // 抛出的只是「原因」：标签在下面统一加，否则画板没给 message 的时候
          // 就成了「适应窗口失败：适应窗口失败」。
          if (!outcome.ok) throw new Error(outcome.error?.message ?? '')
        } catch (error) {
          setNotice({ tone: 'error', text: joinReason(t('fitFailed'), error.message) })
        }
      }, [link, t])

      const frameExport = useCallback(async () => {
        // 连接要从 ref 现取，不能用闭包里那一份：面板重连会换一个实例（`setLink(null)` →
        // 新实例），而画板顶栏那颗按钮点下来时，手上的闭包可能是重连前那一轮渲染的。
        const current = linkRef.current
        if (!current || busy) return
        setBusy('export')
        // 顶栏那颗按钮长在画板那一行里，按下去没有自己的忙碌态可显示，所以过程中
        // 先把这块药丸挂出来，结束时再换成「已导出 PNG / 导出失败」。
        setNotice({ tone: 'ok', text: t('exporting') })
        try {
          const outcome = await current.run('exportPNG', { scale: 2 })
          if (!outcome.ok) throw new Error(outcome.error?.message ?? '')
          const dataUrl = outcome.result?.dataURL ?? ''
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
          const anchor = document.createElement('a')
          anchor.href = dataUrl
          anchor.download = `无边画板-${stamp}.png`
          document.body.appendChild(anchor)
          anchor.click()
          anchor.remove()
          setNotice({ tone: 'ok', text: t('exportDone') })
        } catch (error) {
          setNotice({ tone: 'error', text: joinReason(t('exportFailed'), error.message) })
        } finally {
          setBusy('')
        }
      }, [busy, t])
      exportRef.current = frameExport

      /**
       * 顶栏实测多宽，就告诉画板给它留多宽。
       *
       * 面板顶栏压在画板自己的顶栏上，画板那边靠 `--bl-head-w` 把内容整体右移，
       * 两边才不会叠在一起。宽度随语言 / 状态文案变，所以实测而不是写死；
       * 兜底值在注入的样式里（首帧还没测出来时先按中文宽度留）。
       */
      useEffect(() => {
        const node = headRef.current
        if (!node) return undefined
        const push = () => {
          // 12px 左内边距 + 10px 与画板工具之间的间隙
          const width = Math.ceil(node.getBoundingClientRect?.().width ?? node.offsetWidth ?? 0) + 22
          if (width <= 22 || width === headWidthRef.current) return
          headWidthRef.current = width
          linkRef.current?.post({ type: 'headWidth', width })
        }
        push()
        if (typeof ResizeObserver !== 'function') return undefined
        const observer = new ResizeObserver(push)
        observer.observe(node)
        return () => observer.disconnect()
      }, [])

      // 桥在握手之前不认带 nonce 的消息，所以连上之后再补报一次。
      useEffect(() => {
        if (!link || !headWidthRef.current) return
        link.post({ type: 'headWidth', width: headWidthRef.current })
      }, [link, state.phase])

      // 属性面板的开合由面板这边说了算（画板自己没有这个开关），连上就先报一次
      // 默认值：收起。
      useEffect(() => {
        if (!link) return
        link.post({ type: 'inspector', open: propsOpen })
      }, [link, propsOpen, state.phase])

      // 主题：DSH 切浅色 / 深色时，画板那边的 palette 跟着换（桥写 `html.bl-light`）。
      // 顺带把「激活蓝」带过去（DSH 的蓝色色板，见 readAccent）。
      // `phase` 也进依赖：面板展开（closed → open）时再报一次 —— 收起期间 iframe 可能
      // 换过文档（onLoad 重握手），多点一次保证刚打开那一下画板就是对的明暗。
      useEffect(() => {
        if (!link) return
        link.post({ type: 'theme', mode: theme, accent: readAccent(theme) })
      }, [link, theme, state.phase, phase])

      const style = rect
        ? { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` }
        : { left: '0px', top: '0px', width: '0px', height: '0px', opacity: 0 }
      // 面板自己的激活色（图层 / 属性开关）也跟着 DSH 的蓝走：同一个变量，明暗两套值。
      const accent = readAccent(theme)
      const failed = state.phase === 'error'
      // 图层栏的开关状态由画板报回来（它自己也有 ⌘\ / ⌘K 在用同一个 class）。
      const layersOpen = state.layersOpen === true
      const statusText = failed
        ? `${t('bridgeDown')}${state.message ? `（${state.message}）` : ''}`
        : state.phase === 'handshake'
          ? t('statusHandshake')
          : state.phase === 'busy'
            ? t('statusBusy')
            : t('statusReady')

      // 收起 = 只把它藏起来（.bl-sheet--hidden：visibility:hidden + pointer-events:none），
      // 不卸载 iframe —— 连接、画板状态、正在跑的活都还在；点开只是把帘子掀开。
      const hidden = phase === 'closed'
      const sheetClass = hidden
        ? 'bl-sheet bl-sheet--hidden'
        : phase === 'closing' ? 'bl-sheet bl-sheet--closing' : 'bl-sheet'

      return h('div', {
        ref: sheetRef,
        className: sheetClass,
        'aria-hidden': hidden ? 'true' : undefined,
        // 激活蓝（--bl-accent）从这儿继承下去：面板的开关按钮和桥那边画板顶栏共用它。
        style: { ...style, '--bl-accent': accent },
        role: 'dialog',
        'aria-label': t('title'),
        'data-boundless-sheet': '',
        // 画布那层底色的兜底：画板自己那套 palette 只有暗色，浅色时要在它加载出来前
        // 就先垫一块浅底（见 CSS 里 .bl-sheet[data-bl-theme='light']）。
        'data-bl-theme': theme,
      },
      h('header', { className: 'bl-sheetHead' },
        h('div', { className: 'bl-headInner', ref: headRef },
          h('span', { className: 'bl-sheetTitle' }, h(BoardGlyph, { size: 15 }), h('span', null, t('title'))),
          h('span', {
            className: `bl-dot bl-dot--${failed ? 'error' : state.phase}`,
            title: statusText,
            'data-phase': state.phase,
          }),
          h('span', { className: 'bl-status', title: statusText }, statusText),
          failed
            ? h('button', { type: 'button', className: 'bl-btn', onClick: refresh }, t('retry'))
            : null,
          // 三颗都是图标按钮：文案交给自带的气泡（data-tip）和 aria-label（省下的宽度
          // 就是画板的宽度）。用 data-tip 而不是原生 title —— 原生气泡又慢又不跟主题。
          // 收起面板不在这儿 —— 页头那颗画板按钮是开关，Esc 也能收，顶上不再挂 ×。
          // 三颗挨着放成一组、间距 3px —— 和画板顶栏里那几组按键的组内间距一样。
          h('div', { className: 'bl-headBtns' },
          h('button', {
            type: 'button',
            className: 'bl-btn bl-btn--icon',
            disabled: !link || failed,
            ...tipProps(t('fit')),
            'aria-label': t('fit'),
            onClick: frameFit,
          }, h(FitGlyph)),
          // 导出 PNG 不在这儿：它被放到画板顶栏的最右侧那一组里了（见 frame-bridge.js 的
          // bootExportButton），点了会转回上面那个 frameExport。
          h('button', {
            type: 'button',
            className: layersOpen ? 'bl-btn bl-btn--icon bl-btn--on' : 'bl-btn bl-btn--icon',
            disabled: !link || failed,
            ...tipProps(t('layers')),
            'aria-label': t('layers'),
            'aria-pressed': layersOpen ? 'true' : 'false',
            // 只发意图，不改本地状态：桥那边改完 class 会回报，按钮跟着亮。
            onClick: () => link?.post({ type: 'layers', open: !layersOpen }),
          }, h(LayersGlyph)),
          h('button', {
            type: 'button',
            className: propsOpen ? 'bl-btn bl-btn--icon bl-btn--on' : 'bl-btn bl-btn--icon',
            disabled: !link || failed,
            ...tipProps(t('props')),
            'aria-label': t('props'),
            'aria-pressed': propsOpen ? 'true' : 'false',
            onClick: () => setPropsOpen((value) => !value),
          }, h(PropsGlyph))))),

      // 提示浮在顶栏下沿，不进顶栏：顶栏宽度是实测后报给画板留空位的，
      // 多一句「已导出 PNG」会把画板那排工具整排右移一下，看着像抖了一下。
      notice
        ? h('div', {
          className: `bl-notice bl-notice--${notice.tone === 'ok' ? 'ok' : 'bad'}`,
          role: 'status',
        }, notice.text)
        : null,

      // 顶栏按钮的气泡：固定定位在按钮正下方 8px，居中。
      // 形制照页头那颗「画板」芯片的气泡（同一套 .bl-tip / .bl-tipLabel / data-side）——
      // 只是它那边是按实测宽度落位，这里简单的 translateX(-50%) 居中就够了。
      tip
        ? h('div', {
          className: 'bl-tip bl-tip--bar',
          role: 'tooltip',
          'data-side': 'bottom',
          style: { left: `${tip.x}px`, top: `${tip.y}px` },
        }, h('span', { className: 'bl-tipLabel' }, tip.text))
        : null,

      h('div', { className: 'bl-frameWrap' },
        h('iframe', {
          ref: frameRef,
          className: 'bl-frame',
          src: appUrl || undefined,
          title: t('frameTitle'),
          onLoad: () => linkRef.current?.rehandshake(),
          // 画板要用 IndexedDB 存档，所以不能用 sandbox 的 opaque origin。
          allow: 'clipboard-read; clipboard-write',
        }),
        failed
          ? h('div', { className: 'bl-overlay' },
            h('p', { className: 'bl-overlayTitle' }, t('bridgeDown')),
            h('p', { className: 'bl-overlayHint' }, t('bridgeDownHint')),
            h('p', { className: 'bl-overlayHint' }, state.message ?? ''),
            h('div', { className: 'bl-overlayActions' },
              h('button', { type: 'button', className: 'bl-btn bl-btn--primary', onClick: refresh }, t('retry')),
              h('a', {
                className: 'bl-btn',
                href: '/plugins/boundless/health',
                target: '_blank',
                rel: 'noreferrer',
              }, h(ExternalGlyph), h('span', null, t('health')))))
          : null))
    }

    /* ---------------------------------------------------------------- 样式 */

    const CSS = `
/* 浮窗是定位容器：位置由内联 style 实测给出。 */
.bl-sheet { position: fixed; z-index: 60; display: flex; flex-direction: column; overflow: hidden;
  /* 底：先垫一层实色（DSH 的 bg-base），上面再叠层色。DSH 的层色本身不透明时看不出
     差别；主题把它调成半透明（毛玻璃 / 自定义主题）时，底下的聊天文字也不会透上来。 */
  background: linear-gradient(var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base)), var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-base))), var(--dsw-alias-bg-base);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px;
  /* 四周都有影：顶边与两侧也要（以前只压了一层朝下的影，边上的聊天文字看着像贴进面板）。 */
  box-shadow: 0 0 0 1px rgb(0 0 0 / 6%), 0 0 24px rgb(0 0 0 / 14%), 0 8px 24px rgb(0 0 0 / 14%), 0 24px 64px rgb(0 0 0 / 22%);
  animation: bl-sheet-in 200ms cubic-bezier(.2, .85, .25, 1); }
/* 深色底上黑影要更实，才压得住面板四周的内容。 */
.bl-sheet[data-bl-theme='dark'] { box-shadow: 0 0 0 1px rgb(0 0 0 / 45%), 0 0 28px rgb(0 0 0 / 40%), 0 12px 36px rgb(0 0 0 / 48%), 0 28px 72px rgb(0 0 0 / 60%); }
.bl-sheet--closing { animation: bl-sheet-out 160ms ease-in forwards; }
/* 收起 = 藏起来，不是卸掉：iframe 还留在 DOM 里（visibility:hidden 不渲染，但脚本、网络、
   握手和取活照跑），Agent 的 canvas_* 调用在面板收着时也能落到画板上；点开立刻就是就绪。
   pointer-events:none 让底下聊天区照常点；animation:none 免得再播一遍入场。 */
.bl-sheet--hidden { visibility: hidden; opacity: 0; pointer-events: none; animation: none; }
@keyframes bl-sheet-in { from { opacity: 0; transform: translateY(-14px); } to { opacity: 1; transform: none; } }
@keyframes bl-sheet-out { from { opacity: 1; transform: none; } to { opacity: 0; transform: translateY(-10px); } }
@media (prefers-reduced-motion: reduce) {
  .bl-sheet, .bl-sheet--closing { animation: none; }
}

/* 这一条**不再自己占一行**：它压在画板顶栏那一行的左边，画板那边用 --bl-head-w
   留出等宽的空位（见 src/assets.js），两边合起来看起来只有一条顶栏 ——
   否则顶上并排两条标题栏，名字还写了两遍。
   46px 就是画板的 --bar-h；被让出来的那块空白 pointer-events:none，
   免得挡住了画板自己的按钮。 */
.bl-sheetHead { position: absolute; top: 0; left: 0; right: 0; z-index: 2; display: flex; align-items: center;
  height: 46px; padding: 0 10px 0 12px; background: transparent; border-bottom: 0;
  pointer-events: none; }
.bl-sheetHead > * { pointer-events: auto; }
.bl-headInner { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
/* 顶栏那三颗图标键挨成一组，间距 3px —— 和画板顶栏里那几组按键的组内间距一样。 */
.bl-headBtns { display: inline-flex; align-items: center; gap: 3px; flex: none; }
.bl-sheetTitle { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; font-weight: 500;
  color: var(--dsw-alias-label-primary); white-space: nowrap; }

/* 状态点：连接中呼吸、就绪长亮、出错变红、Agent 在画时换成强调色。 */
.bl-dot { flex: none; width: 7px; height: 7px; border-radius: 50%;
  background: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.bl-dot--ready, .bl-dot--idle { background: var(--dsw-alias-state-success-primary); }
.bl-dot--busy { background: var(--dsw-alias-state-warn-primary);
  animation: bl-pulse 1.1s ease-in-out infinite; }
.bl-dot--error { background: var(--dsw-alias-state-error-primary); }
.bl-dot--handshake { animation: bl-pulse 1.1s ease-in-out infinite; }
@keyframes bl-pulse { 0%, 100% { opacity: .35; } 50% { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .bl-dot--busy, .bl-dot--handshake { animation: none; } }

.bl-status { min-width: 0; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 12px; color: var(--dsw-alias-label-secondary); }

.bl-btn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  flex: none; height: 26px; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary);
  cursor: pointer; font-size: 12px; line-height: 18px; font-family: var(--dsw-font-family);
  text-decoration: none; }
/* 面板顶栏这三颗（适应窗口 / 图层 / 属性）要和画板工具栏那一排按键长得一样：
   无边框的 26×26 方键、平时透明、悬停淡底、开着时只亮图标（不铺底）。 */
.bl-btn--icon { width: 26px; padding: 0; border-color: transparent; color: var(--dsw-alias-label-secondary); }
.bl-btn--icon:not(:disabled):hover { color: var(--dsw-alias-label-primary); }
.bl-btn--on:not(:disabled), .bl-btn--on:not(:disabled):hover { color: var(--bl-accent, var(--dsw-alias-brand-primary));
  border-color: transparent; }
.bl-btn--primary { background: var(--dsw-alias-button-primary-fill); border-color: transparent;
  color: var(--dsw-alias-label-primary-foreground); }
.bl-btn:disabled { opacity: .45; cursor: default; }
.bl-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
@media (hover: hover) {
  /* 次级按钮悬停走水洗色；主按钮必须**排除在外** —— 两者的选择器权重一样，
     谁写在后面谁赢，水洗色（8% 不透明度）会把实色主按钮底冲成近乎透明，
     于是「导出 PNG」悬停时看起来比次级按钮还弱。主按钮用它自己的 hover token。 */
  .bl-btn:not(:disabled):not(.bl-btn--primary):hover { background: var(--dsw-alias-interactive-bg-hover); }
  .bl-btn--primary:not(:disabled):hover { background: var(--dsw-alias-button-primary-hover);
    border-color: transparent; }
}

/* 提示条：浮在顶栏下沿，不占顶栏那一行 —— 顶栏的宽度要实测报给画板留空位，
   提示挤进去会把画板的工具整排推一下。 */
.bl-notice { position: absolute; top: 54px; left: 12px; z-index: 3; display: inline-flex; align-items: center;
  max-width: 60%; padding: 5px 10px; border-radius: var(--dsw-radius-sm); font-size: 12px;
  background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: 0 6px 18px rgb(0 0 0 / 18%); }
.bl-notice--ok { color: var(--dsw-alias-state-success-primary); }
.bl-notice--bad { color: var(--dsw-alias-state-error-primary); }

/* 画布：占满浮窗，底色是画板自己的画布色（#0a0a0a，取自画板 index.html 的
   theme-color）。这是本次唯一一处不走 --dsw-alias-* 的颜色，属于刻意的例外：
   画板是纯暗色应用（它自己也没有浅色主题），这块区域显示的不是 DSH 的界面，
   而是「另一份应用的画布」。不写它的话，iframe 首帧到达前面板会先亮一下浅色底。
   界面 chrome（浮窗、页头、按钮、状态）一律只用 --dsw-alias-*。 */
.bl-frameWrap { position: relative; flex: 1 1 auto; min-height: 0; background: #171717; }
.bl-frame { display: block; width: 100%; height: 100%; border: 0; background: #171717; }
/* 画板自己只有暗色 palette，而我们会在浅色模式下把它的 palette 换成浅色（见
   src/assets.js 的 html.bl-light）。这块底只在 iframe 首帧到达前露一下，所以必须
   跟着同一套明暗走，否则浅色下会先闪一块黑。 */
.bl-sheet[data-bl-theme='light'] .bl-frameWrap,
.bl-sheet[data-bl-theme='light'] .bl-frame { background: #fafafa; }
.bl-overlay { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center;
  justify-content: center; gap: 10px; padding: 24px; text-align: center;
  background: var(--dsw-alias-bg-layer-1); }
.bl-overlayTitle { margin: 0; font-size: 14px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.bl-overlayHint { margin: 0; max-width: 460px; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary); }
.bl-overlayActions { display: flex; gap: 8px; margin-top: 4px; }

/* ---- 页头触发器：形制照 ui-session-panel 的 SessionPanelToggle ----
   共享 Button 的 size=sm + ghost：28px 高、--dsw-radius-sm 圆角、无边框，默认透明、
   文字色 --dsw-alias-label-secondary，图标段 padding-inline 6px 把 16px 图标撑成
   28px 方块；悬停 --dsw-alias-interactive-bg-hover，按下 active；展开
   （aria-expanded）时停在悬停底色并转成主文字色。 */
.bl-headBtn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center;
  gap: 0; flex: none; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer;
  font-size: 12px; line-height: 18px; font-family: var(--dsw-font-family); }
.bl-headBtnGlyph { display: inline-flex; align-items: center; justify-content: center; padding-inline: 6px; }
.bl-headBtnGlyph svg { width: 16px; height: 16px; }
.bl-headBtn[aria-expanded='true'] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }
.bl-headBtn:focus-visible { background: var(--dsw-alias-interactive-bg-hover); outline: none; }
@media (hover: hover) {
  .bl-headBtn:hover { background: var(--dsw-alias-interactive-bg-hover); }
  .bl-headBtn[aria-expanded='true']:hover { background: var(--dsw-alias-interactive-bg-active); }
}

/* ---- 工具提示：照抄 ui-primitives 的 Tooltip（同一个气泡、同一套 side 变换）---- */
.bl-tip { display: inline-flex; align-items: safe center; gap: 8px; position: fixed; z-index: 100;
  width: max-content; box-sizing: border-box; max-width: min(50vw, calc(100vw - 24px));
  max-height: calc(100vh - 24px); overflow: auto; padding: 3px 7px; border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-tooltip-bg); color: var(--dsw-alias-tooltip-label);
  font-size: 13px; line-height: 20px; white-space: pre-line; overflow-wrap: break-word;
  pointer-events: none; animation: bl-tip-in 150ms var(--ds-ease-in-out); }
.bl-tipLabel { min-width: 0; }
.bl-tip[data-side='right'], .bl-tip[data-side='left'] { transform: translateY(-50%); }
.bl-tip[data-side='bottom'] { transform: translateX(-50%); }
.bl-tip[data-side='top'] { transform: translate(-50%, -100%); }
@keyframes bl-tip-in { from { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .bl-tip { animation: none; } }

/* 面板顶栏那三颗按键的气泡，形制照画板自己的气泡：12.5px 字、6×9 内边距、5px 圆角，
   从按钮那一侧「果冻」地弹出来（0.9 → 1.045 → 1）。颜色仍走 DSH 的 tooltip token，
   所以深浅色自动跟。 */
.bl-tip.bl-tip--bar { padding: 6px 9px; font-size: 12.5px; line-height: 1.45; letter-spacing: 0.02em;
  border-radius: 5px; transform-origin: 50% 0;
  animation: bl-bar-tip-jelly 0.32s cubic-bezier(0.2, 0.7, 0.3, 1) both; }
@keyframes bl-bar-tip-jelly {
  0% { opacity: 0; transform: translateX(-50%) scale(0.9); }
  60% { opacity: 1; transform: translateX(-50%) scale(1.045); }
  100% { opacity: 1; transform: translateX(-50%) scale(1); }
}
@media (prefers-reduced-motion: reduce) { .bl-tip.bl-tip--bar { animation: none; } }
`

    /* ---------------------------------------------------------------- 注册 */

    /** 组件要用到 `t`，但注册发生在 apply 里，所以用一个每次 apply 更新的持有者。 */
    const tRef = { current: (key) => key }
    let tBound = false

    /**
     * DSH 现在是浅色还是深色。画板自己只有一套暗色 palette，所以这件事得由我们转达：
     * 见 apply 里读 `ctx.get('theme')`，以及 src/assets.js 里的 `html.bl-light`。
     *
     * 用 store 是为了两边都拿得到：apply 里写入（主题一变就写），浮窗里当外部快照读。
     */
    const themeStore = {
      value: 'dark',
      listeners: new Set(),
      subscribe(fn) {
        this.listeners.add(fn)
        return () => this.listeners.delete(fn)
      },
      snapshot() {
        return this.value
      },
      set(next) {
        const mode = next === 'light' ? 'light' : 'dark'
        if (mode === this.value) return
        this.value = mode
        for (const listener of this.listeners) listener()
      },
    }

    /** 从主题快照里取明暗：拿不到就当深色（画板自己的默认）。 */
    function readColorScheme(theme) {
      const active = theme && typeof theme.getTheme === 'function' ? theme.getTheme()?.active : null
      return active && active.colorScheme === 'light' ? 'light' : 'dark'
    }

    /**
     * 顶栏「激活」用的蓝色 —— 直接用 DSH 自己的蓝色色板（static-blue）：深色 theme 用
     * blue-400，浅色用 blue-600（浅底上要压深才看得清）。这几颗 static token 挂在
     * `body` / `body[data-ds-dark-theme]` 上，所以从 body 的 computed style 读得到；
     * 读不到（测试环境 / 主题样式还没上）就退回同值的字面量。
     */
    function readAccent(mode) {
      const wantLight = mode === 'light'
      const fallback = wantLight ? '#2563eb' : '#60a5fa'
      if (typeof getComputedStyle !== 'function' || typeof document === 'undefined') return fallback
      const host = document.body ?? document.documentElement
      if (!host) return fallback
      const value = getComputedStyle(host).getPropertyValue(wantLight ? '--dsw-static-blue-600' : '--dsw-static-blue-400').trim()
      return value || fallback
    }

    // 给 useSyncExternalStore 用的稳定引用（每渲染换一个新函数会让它反复重订阅）。
    const subscribeTheme = (fn) => themeStore.subscribe(fn)
    const snapshotTheme = () => themeStore.snapshot()
    // slot 的 `useTheme(selector)` 只认明暗两档：preference 可能是 system，active.id 也可能
    // 是用户注册的自定义主题，只有 active.colorScheme 说得准（DSH 自己的说明也这么写）。
    const selectColorScheme = (snapshot) => (snapshot?.active?.colorScheme === 'light' ? 'light' : 'dark')

    return {
      // theme：硬依赖 —— 这样 apply 一定在主题服务就绪之后跑，组件里 props.useTheme
      // 这个 standard prop 也才保证已发布（ui-theme 的说明里就是这么要求的）。
      inject: ['slots', 'locale', 'theme'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICT), 'boundless: dictionaries')
        if (!tBound) {
          tRef.current = ctx.locale.bind(NS)
          tBound = true
        }
        // 主题：跟 DSH 的浅色 / 深色走（`theme/change` 是唯一的连续同步通道）。
        // 组件里首选 slot 的 `useTheme`；这份 store 是给单测 / 宿主没发那个 prop 时兜底。
        ctx.effect(() => {
          const theme = typeof ctx.get === 'function' ? ctx.get('theme') : null
          if (!theme || typeof theme.getTheme !== 'function') return undefined
          themeStore.set(readColorScheme(theme))
          if (typeof ctx.on !== 'function') return undefined
          ctx.on('theme/change', (snapshot) => {
            themeStore.set(snapshot ? readColorScheme({ getTheme: () => snapshot }) : readColorScheme(theme))
          })
          return undefined
        }, 'boundless: theme sync')
        // 样式挂到 document.head：页头芯片在浮窗未打开时也要是成型的。
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin-boundless', '')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => style.remove()
        }, 'boundless: styles')

        // 触发器留在会话页头（拿得到 sessionId），浮窗挂在全局浮层
        // （不受聊天区滚动/裁剪影响），两者用模块级 store 通信。
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'boundless-trigger',
          // 排到「画板」这一排的最左边：git-review 是 -20，这里取 -30。
          order: -30,
          locale: NS,
          label: () => tRef.current('tab'),
        }, CanvasTrigger))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'boundless-sheet',
          order: 31,
          locale: NS,
          label: () => tRef.current('title'),
        }, CanvasSheet))
      },
    }
  },
})

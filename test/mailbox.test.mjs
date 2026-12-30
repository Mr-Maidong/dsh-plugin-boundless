/**
 * 画布桥：登记、挑画布、派活、回执、超时。
 *
 * 这一层是「模型画的 == 用户画的」的落点：工具调用必须先落到一块**已打开**的
 * 画布上，没有画布时立刻失败并给出解法，而不是挂着干等到工具超时。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CanvasBridge, CanvasRegistry, CLAIM_WAIT_MS } from '../src/mailbox.js'

const SESSION = 'session-1'
const CANVAS = 'canvas-1'

test('registry: 登记 / 注销 / 过期', () => {
  const registry = new CanvasRegistry()
  registry.register({ sessionId: SESSION, canvasId: CANVAS, title: '主画布' })
  assert.equal(registry.list().length, 1)
  assert.equal(registry.choose({ sessionId: SESSION }).title, '主画布')

  // 心跳停止超过 60s 就当这块画布没了。
  const entry = registry.bySession.get(SESSION).get(CANVAS)
  entry.lastSeen = Date.now() - 120_000
  assert.equal(registry.choose({ sessionId: SESSION }), null)

  registry.register({ sessionId: SESSION, canvasId: CANVAS })
  assert.equal(registry.unregister(SESSION, CANVAS), true)
  assert.equal(registry.unregister(SESSION, CANVAS), false)
  assert.equal(registry.list().length, 0)
})

test('registry: 优先同一个 Session，其次最近心跳', () => {
  const registry = new CanvasRegistry()
  registry.register({ sessionId: 'a', canvasId: 'ca' })
  registry.register({ sessionId: 'b', canvasId: 'cb' })
  // 同一毫秒内的两次 register 心跳会一样，这里手工拉开，让「最近」是可判定的。
  registry.bySession.get('b').get('cb').lastSeen = Date.now() + 5

  assert.equal(registry.choose({ sessionId: 'a' }).canvasId, 'ca')
  assert.equal(registry.choose({ sessionId: 'b' }).canvasId, 'cb')
  assert.equal(registry.choose({}).canvasId, 'cb')
  // 一个会话都没有时返回 null，让调用方给出「先打开画板」的提示。
  registry.bySession.clear()
  assert.equal(registry.choose({ sessionId: 'a' }), null)
})

test('bridge: 没有画布时立刻失败并给解法', async () => {
  const bridge = new CanvasBridge({ log: () => {} })
  await assert.rejects(
    () => bridge.call({ tool: 'state' }),
    (error) => {
      assert.equal(error.code, 'no_canvas')
      assert.match(error.message, /画板/)
      return true
    },
  )
  bridge.dispose()
})

test('bridge: 派活 → 浏览器取走 → 回执兑现', async () => {
  const bridge = new CanvasBridge({ timeoutMs: 2000, log: () => {} })
  bridge.hello({ sessionId: SESSION, canvasId: CANVAS })

  const call = bridge.call({ tool: 'create', args: { type: 'card', x: 1, y: 2 }, sessionId: SESSION })
  const claimed = await bridge.claim({ sessionId: SESSION, canvasId: CANVAS })
  assert.equal(claimed.calls.length, 1)
  assert.equal(claimed.calls[0].tool, 'create')
  assert.deepEqual(claimed.calls[0].args, { type: 'card', x: 1, y: 2 })

  assert.equal(bridge.settle({ callId: claimed.calls[0].callId, result: { ok: true, id: 'c1' } }), true)
  assert.deepEqual(await call, { ok: true, id: 'c1' })
  assert.equal(bridge.settle({ callId: claimed.calls[0].callId, result: {} }), false)

  const status = bridge.status()
  assert.equal(status.pending, 0)
  assert.deepEqual(status.stats, { calls: 1, done: 1, failed: 0 })
  bridge.dispose()
})

test('bridge: 回执带错误 → 调用被拒绝', async () => {
  const bridge = new CanvasBridge({ timeoutMs: 2000, log: () => {} })
  bridge.hello({ sessionId: SESSION, canvasId: CANVAS })
  const call = bridge.call({ tool: 'exportPNG', sessionId: SESSION })
  const { calls } = await bridge.claim({ sessionId: SESSION })
  bridge.settle({ callId: calls[0].callId, error: { message: '画布很忙', code: 'busy' } })
  await assert.rejects(() => call, (error) => {
    assert.equal(error.message, '画布很忙')
    assert.equal(error.code, 'busy')
    return true
  })
  bridge.dispose()
})

test('bridge: 没人取活就超时失败', async () => {
  const bridge = new CanvasBridge({ timeoutMs: 60, log: () => {} })
  bridge.hello({ sessionId: SESSION, canvasId: CANVAS })
  await assert.rejects(
    () => bridge.call({ tool: 'state', sessionId: SESSION }),
    (error) => {
      assert.equal(error.code, 'timeout')
      assert.match(error.message, /没有回话/)
      return true
    },
  )
  assert.equal(bridge.status().stats.failed, 1)
  bridge.dispose()
})

test('bridge: claim 没活时挂住 waitMs 再返回空', async () => {
  const bridge = new CanvasBridge({ log: () => {} })
  bridge.hello({ sessionId: SESSION, canvasId: CANVAS })
  const started = Date.now()
  const { calls } = await bridge.claim({ sessionId: SESSION, waitMs: 120 })
  const waited = Date.now() - started
  assert.equal(calls.length, 0)
  assert.ok(waited >= 100, `waitMs 应该真的挂住，实际 ${waited}ms`)
  bridge.dispose()
})

test('bridge: claim 挂住期间有活进来会立刻醒来', async () => {
  const bridge = new CanvasBridge({ timeoutMs: 2000, log: () => {} })
  bridge.hello({ sessionId: SESSION, canvasId: CANVAS })
  const waiting = bridge.claim({ sessionId: SESSION, waitMs: CLAIM_WAIT_MS })
  // 下一拍再派活：claim 应该在这之前就挂上了。
  await new Promise((resolve) => setTimeout(resolve, 10))
  const call = bridge.call({ tool: 'state', sessionId: SESSION })
  const { calls } = await waiting
  assert.equal(calls.length, 1)
  bridge.settle({ callId: calls[0].callId, result: { ok: true } })
  assert.deepEqual(await call, { ok: true })
  bridge.dispose()
})

test('bridge: bye 之后没有画布，调用立刻失败', async () => {
  const bridge = new CanvasBridge({ timeoutMs: 2000, log: () => {} })
  bridge.hello({ sessionId: SESSION, canvasId: CANVAS })
  bridge.bye({ sessionId: SESSION, canvasId: CANVAS })
  await assert.rejects(() => bridge.call({ tool: 'state' }), /没有任何打开的画布/)
  bridge.dispose()
})

test('bridge: dispose 把等着的调用一次性失败掉', async () => {
  const bridge = new CanvasBridge({ timeoutMs: 5000, log: () => {} })
  bridge.hello({ sessionId: SESSION, canvasId: CANVAS })
  const call = bridge.call({ tool: 'state', sessionId: SESSION })
  await bridge.claim({ sessionId: SESSION })
  bridge.dispose()
  await assert.rejects(() => call, (error) => {
    assert.equal(error.code, 'plugin_unloaded')
    return true
  })
})

test('bridge: 一次 claim 最多带走 MAX_BATCH 条', async () => {
  const bridge = new CanvasBridge({ timeoutMs: 5000, log: () => {} })
  bridge.hello({ sessionId: SESSION, canvasId: CANVAS })
  const calls = []
  for (let i = 0; i < 12; i += 1) calls.push(bridge.call({ tool: `t${i}`, sessionId: SESSION }).catch(() => {}))
  const first = await bridge.claim({ sessionId: SESSION })
  assert.equal(first.calls.length, 8)
  const second = await bridge.claim({ sessionId: SESSION })
  assert.equal(second.calls.length, 4)
  for (const call of [...first.calls, ...second.calls]) {
    bridge.settle({ callId: call.callId, result: { ok: true } })
  }
  await Promise.all(calls)
  bridge.dispose()
})

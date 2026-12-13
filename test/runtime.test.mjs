import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { adjudicate, continueConversation, getConversation, inbox, intend, kill, resume, send, startConversation }
  from '../src/runtime/index.mjs'

const T = new Date(2026, 11, 13, 15).getTime()
const homes = []
test.after(() => homes.forEach((home) => fs.rmSync(home, { recursive: true, force: true })))

function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-'))
  homes.push(dir)
  return dir
}

const intent = (id, op, at) => ({ id, op: 'intent', soul: 'alice', intent: op, at, why: op })

test('同刻冲突固定 kill > stop > pause > continue，重放结果完全相同', () => {
  const logs = [intent('i-1', 'continue', T), intent('i-2', 'pause', T), intent('i-3', 'stop', T)]
  const one = adjudicate(logs, { soul: 'alice', now: T })
  assert.equal(one.state, 'stopped')
  assert.deepEqual(adjudicate(logs, { soul: 'alice', now: T }), one)
  logs.push({ id: 'i-4', op: 'kill', soul: 'alice', at: T, why: 'boss 叫停', by: 'boss' })
  assert.equal(adjudicate(logs, { soul: 'alice', now: T }).state, 'killed')
  assert.equal(adjudicate(logs, { soul: 'bob', now: T }).state, 'running')
})

test('kill 后 continue 不解除，boss resume 才解除 kill 与 stop 门禁', async () => {
  const dir = home()
  await kill(dir, { soul: 'alice', by: 'boss', at: T, why: '强制终止' })
  const afterContinue = await intend(dir, { soul: 'alice', intent: 'continue', at: T + 1, why: '灵魂请求' })
  assert.equal(afterContinue.control.state, 'killed')
  await intend(dir, { soul: 'alice', intent: 'stop', at: T + 2, why: '停止' })
  const resumed = await resume(dir, { soul: 'alice', by: 'boss', at: T + 3, why: '解除运行门禁' })
  assert.equal(resumed.control.state, 'stopped', 'stop 仍需更晚 continue，kill 解除不代发运行意图')
  const continued = await intend(dir, { soul: 'alice', intent: 'continue', at: T + 4, why: '重新开始' })
  assert.equal(continued.control.state, 'running')
})

test('同刻 kill 高于 resume，任意排列与重放都是 killed', () => {
  const boss = (id, op) => ({ id, op, soul: 'alice', at: T, why: op, by: 'boss' })
  const logs = [boss('i-kill', 'kill'), boss('i-resume', 'resume')]
  const one = adjudicate(logs, { soul: 'alice', now: T })
  assert.equal(one.state, 'killed')
  assert.equal(one.intentId, 'i-kill')
  assert.deepEqual(adjudicate([...logs].reverse(), { soul: 'alice', now: T }), one)
  assert.deepEqual(adjudicate(logs, { soul: 'alice', now: T }), one)
})

test('pause 后 resume 不偷改暂停状态，更晚 continue 才 running', async () => {
  const dir = home()
  await intend(dir, { soul: 'alice', intent: 'pause', at: T, why: '暂停' })
  const resumed = await resume(dir, { soul: 'alice', by: 'boss', at: T + 1, why: '检查门禁' })
  assert.equal(resumed.control.state, 'paused')
  const continued = await intend(dir, { soul: 'alice', intent: 'continue', at: T + 2, why: '重新开始' })
  assert.equal(continued.control.state, 'running')
})

test('stop 后普通 continue 不恢复，boss resume 解除门禁但不代发 continue', async () => {
  const dir = home()
  await intend(dir, { soul: 'alice', intent: 'stop', at: T, why: '停止' })
  const denied = await intend(dir, { soul: 'alice', intent: 'continue', at: T + 1, why: '越权恢复' })
  assert.equal(denied.control.state, 'stopped')
  const resumed = await resume(dir, { soul: 'alice', by: 'boss', at: T + 2, why: '解除 stop' })
  assert.equal(resumed.control.state, 'stopped', 'resume 只放开 stop 门闩，不代发 continue')
  const allowed = await intend(dir, { soul: 'alice', intent: 'continue', at: T + 3, why: '重新开始' })
  assert.equal(allowed.control.state, 'running')
  await intend(dir, { soul: 'alice', intent: 'stop', at: T + 4, why: '重新停止' })
  const relocked = await intend(dir, { soul: 'alice', intent: 'continue', at: T + 5, why: '不能越过新 stop' })
  assert.equal(relocked.control.state, 'stopped')
})

test('stop 门闩只拦 continue，更晚 pause 是最新意图', async () => {
  const dir = home()
  const stopped = await intend(dir, { soul: 'alice', intent: 'stop', at: T, why: '停止' })
  const paused = await intend(dir, { soul: 'alice', intent: 'pause', at: T + 1, why: '暂停' })
  const denied = await intend(dir, { soul: 'alice', intent: 'continue', at: T + 2, why: '越权恢复' })
  assert.equal(denied.control.state, 'paused')
  assert.equal(denied.control.intentId, paused.item.id, 'continue 被门闩忽略，最新意图仍是 pause')
})

test('stop 后 pause 必须等 boss resume 才允许 continue', async () => {
  const dir = home()
  await intend(dir, { soul: 'alice', intent: 'stop', at: T, why: '停止' })
  await intend(dir, { soul: 'alice', intent: 'pause', at: T + 1, why: '暂停' })
  const resumed = await resume(dir, { soul: 'alice', by: 'boss', at: T + 2, why: '解除 stop' })
  assert.equal(resumed.control.state, 'paused', 'boss 只解除 stop 门闩，不抹掉后续 pause')
  const continued = await intend(dir, { soul: 'alice', intent: 'continue', at: T + 3, why: '重新开始' })
  assert.equal(continued.control.state, 'running')
})

test('预算和轮数只在允许执行时消耗，超额明确拒绝且不继续扣账', async () => {
  const dir = home()
  const binding = await startConversation(dir, { soul: 'alice', at: T, budget: 10, maxTurns: 2 })
  const one = await continueConversation(dir, { conversationId: binding.id, at: T, cost: 6 })
  assert.equal(one.allowed, true)
  assert.equal(one.used, 6)
  const over = await continueConversation(dir, { conversationId: binding.id, at: T + 1, cost: 5 })
  assert.equal(over.allowed, false)
  assert.equal(over.state, 'exhausted')
  assert.equal(over.used, 6)
  const last = await continueConversation(dir, { conversationId: binding.id, at: T + 2, cost: 4 })
  assert.equal(last.allowed, true)
  const exhausted = await continueConversation(dir, { conversationId: binding.id, at: T + 3, cost: 0 })
  assert.equal(exhausted.allowed, false)
  assert.match(exhausted.why, /轮数/)
  await assert.rejects(continueConversation(dir, { conversationId: 'c-none', at: T }), /未知/)
  await assert.rejects(continueConversation(dir, {
    conversationId: binding.id, soul: 'bob', at: T,
  }), /不能改道/)
})

test('新信单播；暂停只投递不执行，boss kill 不创建对话', async () => {
  const dir = home()
  await intend(dir, { soul: 'alice', intent: 'pause', at: T, why: '稍后处理' })
  const paused = await send(dir, { from: 'boss', to: 'alice', text: '来信', at: T + 1 })
  assert.equal(paused.route.allowed, false)
  assert.equal(paused.route.state, 'paused')
  assert.equal(getConversation(dir, paused.item.conversationId).endedAt, null, 'pause 保留会话绑定')
  const delivered = inbox(dir, { for: 'alice' }).items[0]
  assert.equal(delivered.legacy, false)
  assert.equal(delivered.path, path.join(dir, 'soul', 'alice', 'inbox', '2026-12.jsonl'))
  assert.equal(inbox(dir, { for: 'alice' }).items.length, 1)
  assert.equal(inbox(dir, { for: 'bob' }).items.length, 0)
  assert.throws(() => inbox(dir, { for: 'alice', by: 'bob' }), /不能读取/)

  await kill(dir, { soul: 'bob', by: 'boss', at: T, why: '禁止运行' })
  const killed = await send(dir, { from: 'boss', to: 'bob', text: '终止后的信', at: T + 1 })
  assert.equal(killed.route.state, 'killed')
  assert.equal(killed.item.conversationId, null)
  assert.equal(inbox(dir, { for: 'bob' }).items[0].decision, 'killed')
})

test('更新一个灵魂的绑定不重写其他 owner，stopped 新信不留活跃绑定', async () => {
  const dir = home()
  const alice = await startConversation(dir, { soul: 'alice', at: T })
  const bob = await startConversation(dir, { soul: 'bob', at: T + 1 })
  const bobFile = path.join(dir, 'soul', 'bob', 'runtime', 'conversations.json')
  const bobBefore = fs.readFileSync(bobFile)
  await continueConversation(dir, { conversationId: alice.id, at: T + 2, cost: 1 })
  assert.deepEqual(fs.readFileSync(bobFile), bobBefore)
  assert.equal(getConversation(dir, alice.id).owner, 'alice')
  assert.equal(getConversation(dir, bob.id).turns, 0)
  await intend(dir, { soul: 'alice', intent: 'stop', at: T + 3, why: '停止' })
  const stopped = await send(dir, { from: 'boss', to: 'alice', text: '只投递', at: T + 4 })
  assert.equal(stopped.route.state, 'stopped')
  assert.equal(getConversation(dir, stopped.item.conversationId).endedAt, T + 4)
  assert.deepEqual(fs.readFileSync(bobFile), bobBefore)
})
test('合法回复沿用对话，伪造 replyTo 与换收件人拒绝，不自动循环', async () => {
  const dir = home()
  const first = await send(dir, { from: 'boss', to: 'alice', text: '请回答', at: T, maxTurns: 5 })
  assert.equal(first.route.allowed, true)
  const reply = await send(dir, {
    from: 'alice', to: 'boss', text: '回答', replyTo: first.item.id,
    conversationId: first.item.conversationId, at: T + 1,
  })
  assert.equal(reply.item.conversationId, first.item.conversationId)
  assert.equal(reply.route.turns, 2)
  await assert.rejects(send(dir, {
    from: 'bob', to: 'boss', text: '冒充', replyTo: first.item.id,
    conversationId: first.item.conversationId, at: T + 2,
  }), /路由不合法/)
  await assert.rejects(send(dir, {
    from: 'alice', to: 'bob', text: '改道', replyTo: first.item.id,
    conversationId: first.item.conversationId, at: T + 2,
  }), /路由不合法/)
  assert.equal(inbox(dir, { for: 'alice' }).items.length, 1, '回信不能反向自动唤醒原灵魂')
})

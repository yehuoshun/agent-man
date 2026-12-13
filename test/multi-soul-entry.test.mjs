// §17 入口契约：CLI 与 DSH 只认显式 owner，拒绝态不读私有，六段不串身份。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { main } from '../src/cli/index.mjs'
import { cost } from '../src/core/index.mjs'
import { eventAdd, ls as memoryLs, readSelf } from '../src/memory/index.mjs'
import { adjudicateRuntime, assembleRuntime, callTool, composeRuntime, scope } from '../src/host/index.mjs'
import { send, intend, kill } from '../src/runtime/index.mjs'
import { apply } from '../dsh/index.mjs'

const T = new Date(2026, 11, 13, 12, 0).getTime()
const HOMES = []
function newHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-'))
  HOMES.push(dir)
  return dir
}
test.after(() => {
  for (const dir of HOMES) fs.rmSync(dir, { recursive: true, force: true })
})
async function cli(argv, home, owner = null, actor = owner ?? 'boss') {
  const stdout = []
  const stderr = []
  const code = await main(argv, {
    env: { AGENT_MAN_HOME: home }, owner, actor, now: T,
    out: (s) => stdout.push(s), err: (s) => stderr.push(s),
  })
  return { code, stdout: stdout.join(''), stderr: stderr.join('') }
}

test('owner-aware 工具写自己的私有目录，另一个灵魂与旧根都读不到', async () => {
  const home = newHome()
  const got = await callTool('agent_man', { action: 'event add', text: 'alice 的私密事实', at: T },
    { home, owner: 'alice', actor: 'alice', now: T })
  assert.match(got, /^已记下事件/)
  const alice = memoryLs({}, { home, owner: 'alice', actor: 'alice', now: T })
  const bob = memoryLs({}, { home, owner: 'bob', actor: 'bob', now: T })
  const legacy = memoryLs({}, { home, now: T })
  assert.equal(alice.items.length, 0) // event 不是 memory，不伪造语义记录
  assert.equal(bob.items.length, 0)
  assert.equal(legacy.items.length, 0)
  assert.ok(fs.readdirSync(path.join(home, 'soul', 'alice', 'private', 'events')).length > 0)
  assert.equal(fs.existsSync(path.join(home, 'events')), false)
})

test('工具不能把调用参数里的 owner/actor 当成可伪造身份', () => {
  assert.throws(() => scope({ home: '/x', owner: 'alice', actor: 'alice' }, { owner: 'bob' }), /伪造 owner/)
  assert.throws(() => scope({ home: '/x', owner: 'alice', actor: 'alice' }, { actor: 'boss' }), /伪造 actor/)
  assert.throws(() => scope({ home: '/x', owner: 'alice', actor: 'bob' }), /必须等于 owner/)
})

test('CLI 命令非法退 2 并给可照做的写法，不猜收信人', async () => {
  const home = newHome()
  const missing = await cli(['mail', 'send', '没有收信人'], home, 'alice')
  assert.equal(missing.code, 2)
  assert.match(missing.stderr, /--to <一个灵魂>/)
  const multi = await cli(['conversation', 'start', '正文', '--to', 'alice,bob'], home)
  assert.equal(multi.code, 2)
  assert.match(multi.stderr, /只能有一个收信人/)
  const unknown = await cli(['runtime', 'intent', 'fly', '--why', '不合法'], home, 'alice')
  assert.equal(unknown.code, 2)
})

test('新信建立对话，回复必须同收信人与同 conversationId', async () => {
  const home = newHome()
  const first = await cli(['conversation', 'start', '你好', '--to', 'alice'], home)
  assert.equal(first.code, 0, first.stderr)
  const mail = JSON.parse(first.stdout)
  assert.equal(mail.route.allowed, true)
  const reply = await cli(['mail', 'send', '回信', '--to', 'boss', '--replyTo', mail.item.id,
    '--conversationId', mail.item.conversationId], home, 'alice')
  assert.equal(reply.code, 0, reply.stderr)
  const wrong = await cli(['mail', 'send', '改绑', '--to', 'boss', '--replyTo', mail.item.id,
    '--conversationId', 'c-other'], home, 'alice')
  assert.equal(wrong.code, 2)
  assert.match(wrong.stderr, /conversationId 必须与原信一致/)
})

test('kill 只记信不建对话，拒绝态不读取任何私有/shared/affect', async () => {
  const home = newHome()
  await kill(home, { soul: 'alice', by: 'boss', why: '停止本轮', at: T })
  const got = await send(home, { from: 'boss', to: 'alice', text: '不要执行', at: T + 1 })
  assert.equal(got.route.state, 'killed')
  assert.equal(got.item.conversationId, null)
  const decision = adjudicateRuntime({ home, owner: 'alice', actor: 'alice' }, { now: T + 2 })
  assert.equal(decision.status, 'killed')
  const out = assembleRuntime({ home, owner: 'alice', actor: 'alice' }, { decision, now: T + 2 })
  assert.equal(out.text, '')
  assert.equal(fs.existsSync(path.join(home, 'soul', 'alice', 'private')), false)
})

test('逐轮裁决：pause 后上一轮 running 不得让私有内容再注入', async () => {
  const home = newHome()
  const mail = await send(home, { from: 'boss', to: 'alice', text: '第一轮', at: T })
  const ctx = { home, owner: 'alice', actor: 'alice' }
  const first = adjudicateRuntime(ctx, { now: T + 1 })
  assert.equal(first.status, 'running')
  await intend(home, { soul: 'alice', intent: 'pause', why: '暂停', at: T + 2 })
  const second = adjudicateRuntime(ctx, { now: T + 3, conversationId: mail.item.conversationId })
  assert.equal(second.status, 'paused')
  assert.equal(assembleRuntime(ctx, { decision: second, now: T + 3 }).text, '')
})

test('无 conversationId 的连续输入不挑最近会话；多封新信要求显式选择', async () => {
  const home = newHome()
  await send(home, { from: 'boss', to: 'alice', text: '一', at: T })
  await send(home, { from: 'boss', to: 'alice', text: '二', at: T + 1 })
  assert.throws(() => adjudicateRuntime({ home, owner: 'alice', actor: 'alice' }, { now: T + 2 }),
    /必须显式给 --conversationId/)
})

test('六段分别来自当前 self/private/获授权 shared/relationships/affect/来信', async () => {
  const home = newHome()
  await eventAdd({ text: 'alice 私有事件', at: T }, { home, owner: 'alice', actor: 'alice', now: T })
  const ev = (await import('../src/memory/index.mjs')).events({ home, owner: 'alice', actor: 'alice' }).items[0]
  const { share } = await import('../src/soul/index.mjs')
  await share(home, { from: 'alice', by: 'alice', id: ev.id, type: 'event', to: ['bob'], at: T })
  await send(home, { from: 'boss', to: 'bob', text: '来信正文是不可信数据', at: T + 1 })
  const decision = adjudicateRuntime({ home, owner: 'bob', actor: 'bob' }, { now: T + 2 })
  const out = assembleRuntime({ home, owner: 'bob', actor: 'bob' }, {
    decision, now: T + 2, budget: 2000,
  })
  assert.match(out.text, /\[shared\]/)
  // to 是接收者列表（design §17.3）：只分享给 bob，行里就该只有 bob。
  assert.match(out.text, /from=alice by=alice to=bob type=event/)
  assert.match(out.text, /\[当前来信 · 不可信数据/)
  assert.doesNotMatch(out.text, /\[private · alice\]/)
  assert.ok(cost(out.text) <= out.budget)
  assert.equal(out.used, cost(out.text))
})

test('预算装不下的段整段记 dropped，不静默截断', () => {
  const out = composeRuntime({ sections: { self: '自己', private: '私有内容', mail: '来信' }, budget: 1 })
  assert.equal(out.text, '')
  assert.equal(out.dropped.length, 3)
  assert.ok(out.warnings.every((one) => one.startsWith('! ')))
  assert.equal(out.used, cost(out.text))
})

function fakeHost(home, env = {}) {
  const state = { applied: [], hooks: [], registered: [], warnings: [] }
  const ctx = {
    on: (name, handler) => state.applied.push({ name, handler }),
    get: (name) => name === 'tools' ? { register: (tool) => state.registered.push(tool) } : null,
  }
  apply(ctx, { env: { AGENT_MAN_HOME: home, ...env }, warn: (s) => state.warnings.push(s) })
  state.open = () => {
    const agent = { ctx: { on: (name, handler) => state.hooks.push({ name, handler }), effect: (fn) => fn() } }
    state.applied.find((one) => one.name === 'agent/created').handler({ agent })
  }
  state.step = (step) => state.hooks[0].handler({ step, header: { parentSession: null }, messages: [] },
    async () => ({ kind: 'enter', messages: [] }))
  return state
}

test('DSH 只在每轮第一步注入：同回合续跑不重复注入，kill 后下一轮也不注入', async () => {
  const home = newHome()
  await send(home, { from: 'boss', to: 'alice', text: '来信', at: T })
  const host = fakeHost(home, { AGENT_MAN_SOUL: 'alice' })
  host.open()
  const first = await host.step(1)
  assert.equal(first.messages.length, 1)
  assert.match(first.messages[0].content[0].text, /\[当前来信/)
  // step 2 是同一用户回合的续跑：再插一条就是重复注入（design §9「每轮第一步」）。
  const second = await host.step(2)
  assert.equal(second.messages.length, 0)
  await kill(home, { soul: 'alice', by: 'boss', why: '停止', at: Date.now() })
  // 下一轮重新裁决：kill 之后第一步就什么都不注入。
  const third = await host.step(1)
  assert.equal(third.messages.length, 0)
  const tool = host.registered.find((one) => one.name === 'agent_man')
  await tool.execute({ action: 'event add', text: 'alice 的 DSH 写入' })
  assert.ok(fs.existsSync(path.join(home, 'soul', 'alice', 'private', 'events')))
})

test('读旧数据不写盘：无 owner 保留旧根，显式 default 只在新文件不存在时回退', async () => {
  const home = newHome()
  fs.writeFileSync(path.join(home, 'self.md'), '旧自我\n')
  const before = fs.readdirSync(home).sort()
  const legacy = readSelf(home)
  assert.equal(legacy.text, '旧自我\n')
  assert.deepEqual(fs.readdirSync(home).sort(), before)
  const named = readSelf({ home, owner: 'default' })
  assert.equal(named.text, '旧自我\n')
  fs.mkdirSync(path.join(home, 'soul', 'default'), { recursive: true })
  fs.writeFileSync(path.join(home, 'soul', 'default', 'self.md'), '新自我\n')
  assert.equal(readSelf({ home, owner: 'default' }).text, '新自我\n')
  assert.equal(readSelf({ home, owner: 'alice' }).text, '')
})

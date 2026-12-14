import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { config } from '../src/core/index.mjs'
import { list as listAffect, stim, snapshot } from '../src/affect/index.mjs'
import { build } from '../src/digest/index.mjs'
import { notes, plans } from '../src/intent/index.mjs'
import { add, addRule, eventAdd, events, list as listMemory, listRules } from '../src/memory/index.mjs'
import { intend, readIntents, send, inbox } from '../src/runtime/index.mjs'
import {
  appendPrivate, readablePrivateData, readableSelf,
  scopePath, share, listShared,
} from '../src/soul/index.mjs'
import { checkHome, claim, ensure, readJsonl } from '../src/store/index.mjs'

const DAY = 24 * 60 * 60 * 1000
const T = new Date(2026, 0, 31, 23, 30).getTime()
const NEXT_MONTH = new Date(2026, 1, 1, 1, 30).getTime()
const homes = []

test.after(() => homes.forEach((home) => fs.rmSync(home, { recursive: true, force: true })) )

function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-domains-'))
  homes.push(dir)
  return dir
}

function ctx(homeDir, owner, now = T) {
  return { home: homeDir, owner, now }
}

function rows(file) {
  return readJsonl(file).items
}

function writeJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${records.map((one) => JSON.stringify(one)).join('\n')}\n`)
}

test('两个命名灵魂的 memory/rules/self/events/affect 私有域互不可见', async () => {
  const dir = home()
  fs.mkdirSync(path.join(dir, 'soul', 'alice', 'affect'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'soul', 'bob', 'affect'), { recursive: true })
  const alice = ctx(dir, 'alice')
  const bob = ctx(dir, 'bob')
  const aliceEvent = await eventAdd({ text: 'alice 的私有事件', at: T, src: 'user' }, alice)
  const bobEvent = await eventAdd({ text: 'bob 的私有事件', at: T, src: 'user' }, bob)
  await add({ key: 'shared-key', fact: 'alice 的私有结论', at: T, evidence: { ids: [aliceEvent.id] } }, alice)
  await add({ key: 'shared-key', fact: 'bob 的私有结论', at: T, evidence: { ids: [bobEvent.id] } }, bob)
  await addRule(alice, { text: 'alice 的规矩', why: 'alice only', at: T, now: T })
  await addRule(bob, { text: 'bob 的规矩', why: 'bob only', at: T, now: T })

  // 这组 self/affect 记录让隔离覆盖到非 JSONL 的自我块与情绪状态。
  await (await import('../src/memory/index.mjs')).setSelf(alice, 'alice 的 self', { now: T })
  await (await import('../src/memory/index.mjs')).setSelf(bob, 'bob 的 self', { now: T })
  await stim(alice, { kind: 'task.fail', why: 'alice 的失败刺激', at: T })
  await stim(bob, { kind: 'promise.kept', why: 'bob 的成功刺激', at: T })

  const aliceMemory = listMemory({}, alice).items
  const bobMemory = listMemory({}, bob).items
  assert.deepEqual(aliceMemory.map((one) => one.fact), ['alice 的私有结论'])
  assert.deepEqual(bobMemory.map((one) => one.fact), ['bob 的私有结论'])
  assert.deepEqual(events(alice, { from: T - DAY, to: T + DAY }).items.map((one) => one.text), ['alice 的私有事件'])
  assert.deepEqual(events(bob, { from: T - DAY, to: T + DAY }).items.map((one) => one.text), ['bob 的私有事件'])
  assert.deepEqual(listRules(alice).items.map((one) => one.text), ['alice 的规矩'])
  assert.deepEqual(listRules(bob).items.map((one) => one.text), ['bob 的规矩'])

  const selfA = (await import('../src/memory/index.mjs')).readSelf(alice)
  const selfB = (await import('../src/memory/index.mjs')).readSelf(bob)
  assert.equal(selfA.text, 'alice 的 self\n')
  assert.equal(selfB.text, 'bob 的 self\n')
  assert.equal(listAffect(alice, { from: T - 1, to: T + 1 }).items.length, 1)
  assert.equal(listAffect(bob, { from: T - 1, to: T + 1 }).items.length, 1)
  assert.notEqual(snapshot(alice, { now: T }).why, snapshot(bob, { now: T }).why)
})

test('default 旧根只读回退，第一次写入分叉到 soul/default 且不广播给命名灵魂', async () => {
  const dir = home()
  const oldEvent = { id: 'e-old', at: T, text: '旧根事件', src: { origin: 'user' } }
  const oldMemory = { id: 'm-old', at: T, key: 'legacy', fact: '旧根结论', imp: 0, from: T, to: null, by: null, evidence: { ids: ['e-old'], from: null, to: null }, seen: 0 }
  fs.writeFileSync(path.join(dir, 'self.md'), '旧根 self\n')
  writeJsonl(path.join(dir, 'memory.jsonl'), [oldMemory])
  writeJsonl(path.join(dir, 'events', '2026-01-31.jsonl'), [oldEvent])

  const oldRead = readablePrivateData({ home: dir, owner: 'default' }, 'memory', T)
  assert.equal(oldRead.legacy, true)
  assert.equal(rows(oldRead.path)[0].id, 'm-old')
  assert.equal(readableSelf(dir, 'default').legacy, true)
  assert.equal(readableSelf(dir, 'alice').legacy, false)

  appendPrivate(dir, 'default', 'memory', { ...oldMemory, id: 'm-new', owner: 'default', key: 'new', fact: 'default 新结论' })
  const defaultEvent = await eventAdd({ text: 'default 新事件', at: T, src: 'user' }, ctx(dir, 'default'))
  const current = readablePrivateData({ home: dir, owner: 'default' }, 'memory', T)
  assert.equal(current.legacy, false)
  assert.deepEqual(rows(current.path).map((one) => one.id), ['m-new'])
  assert.deepEqual(rows(path.join(dir, 'memory.jsonl')).map((one) => one.id), ['m-old'])
  assert.equal(listMemory({}, ctx(dir, 'alice')).items.length, 0)
  assert.equal(events(ctx(dir, 'alice'), { from: T - 1, to: T + 1 }).items.length, 0)
  assert.equal(events(ctx(dir, 'default'), { from: T - 1, to: T + 1 }).items.some((one) => one.id === defaultEvent.id), true)
})

test('跨日跨月 recall/digest 与 intent 分片按 owner 读取，摘要不混入另一主体', async () => {
  const dir = home()
  const alice = ctx(dir, 'alice', NEXT_MONTH)
  const bob = ctx(dir, 'bob', NEXT_MONTH)
  const aOld = await eventAdd({ text: 'alice 一月事件', at: T, src: 'user' }, { ...alice, now: T })
  const aNew = await eventAdd({ text: 'alice 二月事件', at: NEXT_MONTH, src: 'user' }, alice)
  const bNew = await eventAdd({ text: 'bob 二月事件', at: NEXT_MONTH, src: 'user' }, bob)
  await add({ key: 'a-old', fact: 'alice 一月结论', at: T, evidence: { ids: [aOld.id] } }, { ...alice, now: T })
  await add({ key: 'a-new', fact: 'alice 二月结论', at: NEXT_MONTH, evidence: { ids: [aNew.id] } }, alice)
  await add({ key: 'b-new', fact: 'bob 二月结论', at: NEXT_MONTH, evidence: { ids: [bNew.id] } }, bob)
  await notes.add(alice, { text: 'alice 跨月便条', at: T, trigger: '跨月', now: NEXT_MONTH })
  await plans.add(alice, { text: 'alice 跨月日程', at: T, due: NEXT_MONTH, now: NEXT_MONTH })
  await intend(dir, { soul: 'alice', intent: 'pause', why: 'alice pause', at: NEXT_MONTH })
  await intend(dir, { soul: 'bob', intent: 'continue', why: 'bob continue', at: NEXT_MONTH })

  const aEvents = events(alice, { from: T - 1, to: NEXT_MONTH + 1 }).items
  assert.deepEqual(aEvents.map((one) => one.text), ['alice 一月事件', 'alice 二月事件'])
  assert.deepEqual(events(bob, { from: T - 1, to: NEXT_MONTH + 1 }).items.map((one) => one.text), ['bob 二月事件'])
  assert.deepEqual(notes.list(alice, { now: NEXT_MONTH }).items.map((one) => one.text), ['alice 跨月便条'])
  assert.deepEqual(plans.list(alice, { now: NEXT_MONTH }).items.map((one) => one.text), ['alice 跨月日程'])
  assert.equal(readIntents(dir, 'alice', NEXT_MONTH).items.every((one) => one.soul === 'alice'), true)
  assert.equal(readIntents(dir, 'bob', NEXT_MONTH).items.every((one) => one.soul === 'bob'), true)

  const aDigest = build({ home: dir, owner: 'alice', now: NEXT_MONTH, budget: 4000 })
  const bDigest = build({ home: dir, owner: 'bob', now: NEXT_MONTH, budget: 4000 })
  assert.match(`${aDigest.body}\n${aDigest.header}`, /alice/)
  assert.doesNotMatch(`${aDigest.body}\n${aDigest.header}`, /bob/)
  assert.match(`${bDigest.body}\n${bDigest.header}`, /bob/)
  assert.doesNotMatch(`${bDigest.body}\n${bDigest.header}`, /alice/)
})

test('shared 不复制私有记录，只有明确 to 的接收者可见；inbox 只按授权可读', async () => {
  const dir = home()
  const alice = ctx(dir, 'alice')
  const source = await eventAdd({ text: '只分享给 bob', at: T, src: 'user' }, alice)
  const shared = await share(dir, {
    id: source.id, from: 'alice', by: 'alice', to: ['bob'], type: 'event', at: NEXT_MONTH, originalAt: T,
  })
  assert.equal(listShared(dir, { for: 'bob' }).items.length, 1)
  assert.equal(listShared(dir, { for: 'bob' }).items[0].ref.owner, 'alice')
  assert.equal(listShared(dir, { for: 'carol' }).items.length, 0)
  assert.equal(listShared(dir, { for: 'alice' }).items.length, 0)
  assert.equal(fs.existsSync(scopePath(dir, 'bob', 'private', 'events', '2026-01-31.jsonl')), false)
  assert.equal(shared.to.includes('carol'), false)

  await send(dir, { from: 'alice', to: 'bob', text: '一封明确寄给 bob 的信', at: NEXT_MONTH })
  assert.equal(inbox(dir, { for: 'bob' }).items.length, 1)
  assert.throws(() => inbox(dir, { for: 'bob', by: 'alice' }), /不能读取别人的 inbox/)
  assert.equal(inbox(dir, { for: 'carol' }).items.length, 0)
})

test('root schema/config 与集中发号保持全局 id 唯一，且裸字符串 home 旧调用继续可读', async () => {
  const dir = home()
  ensure(dir)
  assert.equal(checkHome(dir).ok, true)
  assert.equal(config.load({ homeDir: dir, now: T }).soul.current, 'default')
  const ids = await Promise.all(Array.from({ length: 12 }, () => claim(dir, 'e', T)))
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(ids.every((id) => fs.existsSync(path.join(dir, 'state', 'ids', id))))

  const old = { id: 'e-legacy', at: T, text: '裸 home 旧调用', src: { origin: 'user' } }
  writeJsonl(path.join(dir, 'events', '2026-01-31.jsonl'), [old])
  assert.deepEqual(events(dir, { from: T - 1, to: T + 1 }).items.map((one) => one.id), ['e-legacy'])
  assert.equal(readablePrivateData(dir, 'events', T).owner, null)
})

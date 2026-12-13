import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  appendPrivate, listShared, readPrivate, readableSelf, revoke, scopePath, share,
} from '../src/soul/index.mjs'

const T = new Date(2026, 11, 13, 15).getTime()
const homes = []
test.after(() => homes.forEach((home) => fs.rmSync(home, { recursive: true, force: true })))

function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-'))
  homes.push(dir)
  return dir
}

const event = { id: 'e-1', owner: 'default', at: T, text: '只给接收者看', src: { origin: 'user' } }

test('私有记录按 owner 隔离，旧根数据只映射 default 且新旧不合并', () => {
  const dir = home()
  fs.writeFileSync(path.join(dir, 'memory.jsonl'), '{"id":"m-old","at":1,"fact":"旧"}\n')
  assert.equal(readPrivate(dir, 'alice', 'memory', T).items.length, 0)
  const legacy = readPrivate(dir, 'default', 'memory', T)
  assert.equal(legacy.legacy, true)
  assert.equal(legacy.items[0].id, 'm-old')
  appendPrivate(dir, 'default', 'memory', { id: 'm-new', owner: 'default', at: T, fact: '新' })
  const current = readPrivate(dir, 'default', 'memory', T)
  assert.deepEqual(current.items.map((one) => one.id), ['m-new'])
  assert.equal(current.legacy, false)
  assert.throws(() => appendPrivate(dir, 'alice', 'memory', event), /owner/)
})

test('显式分享只投影给 to，来源与分享者分离且原条修改不改快照', async () => {
  const dir = home()
  appendPrivate(dir, 'default', 'events', event)
  const item = await share(dir, {
    id: event.id, from: 'default', by: 'boss', authorized: true,
    to: ['alice', 'bob'], type: 'event', at: T, originalAt: event.at,
  })
  assert.equal(item.text, event.text)
  assert.deepEqual(listShared(dir, { for: 'alice' }).items[0].ref, {
    owner: 'default', scope: 'private', id: 'e-1',
  })
  assert.equal(listShared(dir, { for: 'bob' }).items.length, 1)
  assert.equal(listShared(dir, { for: 'carol' }).items.length, 0)
  assert.throws(() => listShared(dir, { for: 'alice', by: 'bob' }), /不能枚举/)
  appendPrivate(dir, 'default', 'events', { ...event, id: 'e-2', text: '后来改了' })
  assert.equal(listShared(dir, { for: 'alice' }).items[0].text, '只给接收者看')
})

test('分享与 affect 读取投影保留真实来源、legacy 标记和实际路径', async () => {
  const dir = home()
  const legacyEvent = path.join(dir, 'events', '2026-12-13.jsonl')
  fs.mkdirSync(path.dirname(legacyEvent), { recursive: true })
  fs.writeFileSync(legacyEvent, `${JSON.stringify(event)}\n`)
  const shared = await share(dir, {
    id: event.id, from: 'default', by: 'default', to: ['alice'], type: 'event',
    at: T, originalAt: T,
  })
  assert.deepEqual(shared.source, { owner: 'default', scope: 'private', legacy: true, path: legacyEvent })
  assert.deepEqual(listShared(dir, { for: 'alice' }).items[0].source, shared.source)
  const legacyAffect = path.join(dir, 'state', 'affect-2026-12.jsonl')
  fs.mkdirSync(path.dirname(legacyAffect), { recursive: true })
  fs.writeFileSync(legacyAffect, `${JSON.stringify({ id: 'a-legacy', at: T, why: '旧情绪' })}\n`)
  const affect = await share(dir, {
    id: 'a-legacy', from: 'default', by: 'default', to: ['alice'], type: 'affect',
    at: T, originalAt: T,
  })
  assert.deepEqual(affect.source, { owner: 'default', scope: 'affect', legacy: true, path: legacyAffect })
})
test('缺四元组、未持有记录和未授权转述都拒绝，撤回逐接收者生效', async () => {
  const dir = home()
  appendPrivate(dir, 'default', 'events', event)
  await assert.rejects(share(dir, { id: 'e-1', from: 'default', to: ['alice'], type: 'event' }), /by/)
  await assert.rejects(share(dir, {
    id: 'missing', from: 'default', by: 'default', to: ['alice'], type: 'event', originalAt: T,
  }), /未持有/)
  await assert.rejects(share(dir, {
    id: 'e-1', from: 'default', by: 'boss', to: ['alice'], type: 'event',
  }), /authorized/)
  await share(dir, {
    id: 'e-1', from: 'default', by: 'default', to: ['alice', 'bob'], type: 'event', at: T,
  })
  const shares = listShared(dir, { for: 'alice' }).items
  revoke(dir, { id: shares[0].id, from: 'default', by: 'default', for: 'alice', to: ['alice'], at: T + 1 })
  assert.equal(listShared(dir, { for: 'alice' }).items.length, 0)
  assert.equal(listShared(dir, { for: 'bob' }).items.length, 1)
  assert.throws(() => revoke(dir, {
    id: shares[0].id, from: 'default', by: 'default', for: 'bob', to: ['carol'],
  }), /撤回/)
})

test('非 boss 不能伪造 from 越权撤回别人的分享', async () => {
  const dir = home()
  appendPrivate(dir, 'default', 'events', event)
  const item = await share(dir, {
    id: event.id, from: 'default', by: 'default', to: ['alice'], type: 'event',
    at: T, originalAt: event.at,
  })
  assert.throws(() => revoke(dir, {
    id: item.id, from: 'alice', by: 'alice', for: 'alice', to: ['alice'], at: T + 1,
  }), /from 为自己/)
  assert.equal(listShared(dir, { for: 'alice' }).items.length, 1)
})

test('只给分享时刻、不给 originalAt：找原记录也用这个时刻，绝不退回真实时钟', async () => {
  const dir = home()
  // 一份远在过去的事件：只有把"找原记录"钉在 at 上才找得到。若拿真实时钟去算分片，
  // 过零点、跨月、或者哪天换成别的机器跑，这条就会报「来源主体没有这条 event」。
  const old = { ...event, id: 'e-old', at: new Date(2024, 2, 5, 9).getTime() }
  appendPrivate(dir, 'default', 'events', old)
  const sharedAt = new Date(2026, 11, 13, 23, 59).getTime()
  const item = await share(dir, {
    id: old.id, from: 'default', by: 'default', to: ['alice'], type: 'event', at: sharedAt,
  })
  assert.equal(item.source.scope, 'private')
  assert.equal(listShared(dir, { for: 'alice' }).items.length, 1)
})

test('分享 event、note、plan 按原记录时间跨日月定位，而不是分享时间', async () => {
  const dir = home()
  const records = [
    ['events', { ...event, at: new Date(2026, 0, 31, 23).getTime() }],
    ['notes', { id: 'n-old', owner: 'default', at: new Date(2026, 0, 31, 23).getTime(), text: '旧便条' }],
    ['plans', { id: 'p-old', owner: 'default', at: new Date(2025, 11, 1).getTime(), text: '跨年日程' }],
  ]
  for (const [kind, record] of records) appendPrivate(dir, 'default', kind, record)
  const sharedAt = new Date(2026, 1, 2).getTime()
  for (const [kind, record] of records) {
    const item = await share(dir, {
      id: record.id, from: 'default', by: 'default', to: ['alice'],
      type: kind === 'events' ? 'event' : kind.slice(0, -1), at: sharedAt, originalAt: record.at,
    })
    assert.equal(item.text, record.text)
  }
  assert.deepEqual(listShared(dir, { for: 'alice' }).items.map((one) => one.ref.id), ['e-1', 'n-old', 'p-old'])
})

test('affect 分享按已校验 originalAt 读取同月原分片', async () => {
  const dir = home()
  const originalAt = new Date(2026, 0, 10).getTime()
  const file = scopePath(dir, 'default', 'affect', 'affect-2026-01.jsonl')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ id: 'a-same', owner: 'default', at: originalAt, why: '同月情绪' })}\n`)
  const item = await share(dir, {
    id: 'a-same', from: 'default', by: 'default', to: ['alice'], type: 'affect',
    at: new Date(2026, 0, 20).getTime(), originalAt,
  })
  assert.equal(item.text, '同月情绪')
  assert.equal(item.ref.scope, 'affect')
})

test('affect 分享按 originalAt 跨月定位，不按分享时间或缺省时间', async () => {
  const dir = home()
  const originalAt = new Date(2025, 11, 31, 23).getTime()
  const file = scopePath(dir, 'default', 'affect', 'affect-2025-12.jsonl')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ id: 'a-old', owner: 'default', at: originalAt, why: '旧月情绪' })}\n`)
  const item = await share(dir, {
    id: 'a-old', from: 'default', by: 'default', to: ['alice'], type: 'affect',
    at: new Date(2026, 0, 2).getTime(), originalAt,
  })
  assert.equal(item.text, '旧月情绪')
  await assert.rejects(share(dir, {
    id: 'a-old', from: 'default', by: 'default', to: ['alice'], type: 'affect', at: T,
  }), /没有这条 affect/)
})

test('旧 self 只给 default，审计返回明确 owner/scope，不替命名灵魂复制', () => {
  const dir = home()
  fs.writeFileSync(path.join(dir, 'self.md'), 'default 自己\n')
  assert.equal(readableSelf(dir, 'default').legacy, true)
  assert.equal(readableSelf(dir, 'alice').legacy, false)
  assert.equal(fs.existsSync(readableSelf(dir, 'alice').path), false)
})

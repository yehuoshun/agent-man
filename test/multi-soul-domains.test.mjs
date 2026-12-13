import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { affectDataFile, affectDataShards, scopePath } from '../src/soul/index.mjs'
import { record as affectRecord } from '../src/affect/index.mjs'
import { add, addRule, eventAdd, listRules, ls, readSelf, setSelf } from '../src/memory/index.mjs'
import { notes, plans } from '../src/intent/index.mjs'
import { debt, brief } from '../src/mind/index.mjs'
import { build } from '../src/digest/index.mjs'
import { ensure, appendJsonl, readJsonl } from '../src/store/index.mjs'

const HOMES = []
const NOW = new Date(2026, 10, 13, 12).getTime()
const LAST_MONTH = new Date(2026, 9, 31, 12).getTime()
const LAST_DAY = new Date(2026, 10, 12, 12).getTime()
const QUIET = { say: () => {}, warn: () => {} }

function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-man-'))
  HOMES.push(dir)
  return dir
}

function ctx(dir, owner) {
  return { home: dir, owner, now: NOW }
}

test.after(() => {
  for (const dir of HOMES) fs.rmSync(dir, { recursive: true, force: true })
})

test('旧字符串 home 仍读写根分片，owner 写入不改根 schema/config/id', async () => {
  const dir = home()
  const old = await eventAdd({ text: '旧调用事件', at: LAST_DAY, imp: 1, src: { origin: 'user' } }, dir)
  assert.ok(fs.existsSync(path.join(dir, 'events', '2026-11-12.jsonl')))
  const before = fs.readFileSync(path.join(dir, 'schema.json'), 'utf8')
  await eventAdd({ text: '甲的事件', at: NOW, imp: 1, src: { origin: 'user' } }, ctx(dir, '甲'))
  assert.equal(fs.readFileSync(path.join(dir, 'schema.json'), 'utf8'), before)
  assert.equal(fs.existsSync(path.join(dir, 'config.json')), false)
  assert.deepEqual((await import('../src/memory/index.mjs')).events(dir).items.map((x) => x.text), ['旧调用事件'])
  assert.equal(old.id.startsWith('e'), true)
})

test('双灵魂 self/private/intent/affect/mind 严格隔离', async () => {
  const dir = home()
  for (const owner of ['甲', '乙']) {
    const c = ctx(dir, owner)
    await setSelf(c, `${owner}的自我`)
    const event = await eventAdd({ text: `${owner}的事件`, at: NOW, imp: 2, src: { origin: 'user' } }, c)
    await add({ key: 'who', fact: `${owner}的结论`, imp: 2, at: NOW, evidence: { ids: [event.id] } }, c)
    await addRule(c, { text: `${owner}的规矩`, why: '隔离测试', at: NOW })
    await notes.add(c, { text: `${owner}的便条`, trigger: owner, at: NOW })
    await plans.add(c, { text: `${owner}的日程`, due: NOW + 3600000, at: NOW })
    affectRecord(c, { kind: 'user.praise', why: `${owner}独有`, at: NOW })
    await debt.bump(c, { at: NOW, imp: 1 })
  }
  for (const owner of ['甲', '乙']) {
    const c = ctx(dir, owner)
    assert.equal(readSelf(c).text, `${owner}的自我\n`)
    assert.deepEqual(ls({ all: true }, c).items.map((x) => x.fact), [`${owner}的结论`])
    assert.deepEqual(listRules(c).items.map((x) => x.text), [`${owner}的规矩`])
    assert.deepEqual(notes.list(c, { now: NOW }).items.map((x) => x.text), [`${owner}的便条`])
    assert.deepEqual(plans.list(c, { now: NOW }).items.map((x) => x.text), [`${owner}的日程`])
    assert.equal(debt.state(c, { now: NOW }).unconsolidated, 1)
    assert.match(brief(c, { now: NOW }).situation.weakest[0].text, new RegExp(owner))
    assert.equal((await import('../src/memory/index.mjs')).events(c).items[0].text, `${owner}的事件`)
  }
})

test('default 新 memory 存在即不合并旧 memory，新 self 同理', async () => {
  const dir = home()
  const old = await eventAdd({ text: '旧根事件', at: NOW, imp: 1, src: { origin: 'user' } }, dir)
  await add({ key: 'root', fact: '只留根结论', imp: 1, at: NOW, evidence: { ids: [old.id] } }, { home: dir, now: NOW })
  const def = ctx(dir, 'default')
  assert.equal(ls({ all: true }, def).items[0].fact, '只留根结论')
  const fresh = await eventAdd({ text: '新默认事件', at: NOW, imp: 1, src: { origin: 'user' } }, def)
  await add({ key: 'new', fact: '新默认结论', imp: 1, at: NOW, evidence: { ids: [fresh.id] } }, def)
  assert.deepEqual(ls({ all: true }, def).items.map((x) => x.fact), ['新默认结论'])
})

test('events 按日文件粒度回退：同名新分片遮蔽，异日仍可回退', async () => {
  const dir = home()
  ensure(dir)
  appendJsonl(path.join(dir, 'events', '2026-11-12.jsonl'), { id: 'old-day', at: LAST_DAY, text: '旧日', src: { origin: 'user' } })
  appendJsonl(path.join(dir, 'events', '2026-11-13.jsonl'), { id: 'old-today', at: NOW, text: '旧今日', src: { origin: 'user' } })
  const def = ctx(dir, 'default')
  await eventAdd({ text: '新今日', at: NOW, imp: 1, src: { origin: 'user' } }, def)
  const got = (await import('../src/memory/index.mjs')).events(def)
  assert.deepEqual(got.items.map((x) => x.text), ['旧日', '新今日'])
})

test('affect 按月文件粒度回退，不重复合并同名旧分片', async () => {
  const dir = home()
  ensure(dir)
  appendJsonl(path.join(dir, 'state', 'affect-2026-10.jsonl'), { op: 'clear', at: LAST_MONTH })
  appendJsonl(path.join(dir, 'state', 'affect-2026-11.jsonl'), { op: 'clear', at: NOW })
  const def = ctx(dir, 'default')
  affectRecord(def, { kind: 'user.praise', why: '新本月', at: NOW })
  const files = affectDataShards(def).map((x) => path.basename(x)).sort()
  assert.deepEqual(files, ['affect-2026-10.jsonl', 'affect-2026-11.jsonl'])
  assert.ok(fs.existsSync(affectDataFile(def, NOW)))
})

test('跨日跨月 recall/digest 只读当前 owner', async () => {
  const dir = home()
  const c = ctx(dir, '甲')
  const one = await eventAdd({ text: '上月独有事件', at: LAST_MONTH, imp: 1, src: { origin: 'user' } }, c)
  await eventAdd({ text: '昨日独有事件', at: LAST_DAY, imp: 1, src: { origin: 'user' } }, c)
  await add({ key: 'last', fact: '上月结论', imp: 1, at: LAST_MONTH, evidence: { ids: [one.id] } }, c)
  const built = build({ home: c, now: NOW, budget: 1200 })
  assert.ok(built.body.includes('上月独有事件'))
  assert.ok(built.body.includes('昨日独有事件'))
  assert.ok(built.body.includes('上月结论'))
})

test('共享引用不复制到接收者 private，根配置不被 owner 读写触碰', async () => {
  const dir = home()
  const a = ctx(dir, '甲')
  const event = await eventAdd({ text: '甲私有', at: NOW, imp: 1, src: { origin: 'user' } }, a)
  await add({ key: 'private', fact: '甲私有结论', imp: 1, at: NOW, evidence: { ids: [event.id] } }, a)
  const shared = await (await import('../src/soul/index.mjs')).share(dir, {
    from: '甲', by: '甲', to: ['乙'], type: 'memory', id: ls({ all: true }, a).items[0].id, at: NOW,
  })
  assert.equal(shared.ref.owner, '甲')
  assert.equal(ls({ all: true }, ctx(dir, '乙')).items.length, 0)
  assert.equal(fs.existsSync(path.join(dir, 'soul', '乙', 'private', 'memory.jsonl')), false)
})

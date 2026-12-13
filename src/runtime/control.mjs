import fs from 'node:fs'
import path from 'node:path'

import { now as coreNow } from '../core/index.mjs'
import { scopePath, soulName } from '../soul/index.mjs'
import { appendJsonl, claim, readJsonl, writeAtomic } from '../store/index.mjs'

const INTENTS = new Set(['continue', 'pause', 'stop'])
const RANK = { continue: 1, pause: 2, stop: 3, kill: 4, resume: 0 }

export async function intend(home, input = {}) {
  const soul = soulName(input.soul)
  if (!INTENTS.has(input.intent)) throw new TypeError('运行意图只认 continue / pause / stop')
  const at = time(input.at)
  const id = await claim(home, 'i', at)
  const item = { id, op: 'intent', soul, intent: input.intent, at, why: reason(input.why), by: soul }
  appendIntent(home, item)
  return { item, control: await decide(home, { soul, now: at }) }
}

export async function kill(home, input = {}) {
  return bossControl(home, { ...input, op: 'kill' })
}

export async function resume(home, input = {}) {
  return bossControl(home, { ...input, op: 'resume' })
}

async function bossControl(home, input) {
  if (input.by !== 'boss') throw new TypeError(`${input.op} 只能由 boss 显式执行`)
  const soul = soulName(input.soul)
  const at = time(input.at)
  const id = await claim(home, 'i', at)
  const item = { id, op: input.op, soul, at, why: reason(input.why), by: 'boss' }
  appendIntent(home, item)
  return { item, control: await decide(home, { soul, now: at }) }
}

// 纯函数：同一组日志重放必得同一状态。普通 continue 不能越过 stop，boss resume 解除门禁。
export function adjudicate(records, input = {}) {
  const soul = soulName(input.soul)
  const now = time(input.now)
  const items = records.filter((one) => one && one.soul === soul && Number.isFinite(one.at) && one.at <= now)
    .map((one, sequence) => ({ one, sequence }))
    .sort((a, b) => a.one.at - b.one.at || (RANK[a.one.op] ?? RANK[a.one.intent] ?? -1)
      - (RANK[b.one.op] ?? RANK[b.one.intent] ?? -1) || compareId(a.one, b.one) || a.sequence - b.sequence)
  let killed = null
  let latch = false
  let latest = null
  for (const { one } of items) {
    // 同刻按 resume → continue → pause → stop → kill 折叠，输入顺序不影响结果。
    if (one.op === 'resume') {
      killed = null
      latch = false
      continue
    }
    if (one.op === 'kill') {
      killed = one
      continue
    }
    if (one.op === 'intent') {
      if (one.intent === 'continue' && latch) continue
      if (one.intent === 'stop') latch = true
      latest = one
    }
  }
  if (killed) return result(soul, 'killed', killed, now, killed.why)
  if (latest?.intent === 'stop') return result(soul, 'stopped', latest, now, latest.why)
  if (latest?.intent === 'pause') return result(soul, 'paused', latest, now, latest.why)
  return result(soul, 'running', latest, now, latest?.why ?? '新灵魂默认允许继续')
}

export async function decide(home, input = {}) {
  const soul = soulName(input.soul)
  const at = time(input.now)
  const control = adjudicate(readIntents(home, soul, at).items, { soul, now: at })
  const file = scopePath(home, soul, 'runtime', 'control.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  await writeAtomic(file, `${JSON.stringify(control)}\n`)
  return control
}

export function readIntents(home, soul, at = coreNow()) {
  const root = scopePath(home, soulName(soul), 'runtime')
  let names = []
  try { names = fs.readdirSync(root) } catch (e) {
    if (e && e.code === 'ENOENT') return { items: [], bad: 0 }
    throw e
  }
  const items = []
  let bad = 0
  for (const name of names.filter((one) => /^intents-\d{4}-\d{2}\.jsonl$/.test(one)).sort()) {
    const got = readJsonl(path.join(root, name))
    bad += got.bad
    items.push(...got.items.filter((one) => Number.isFinite(one.at) && one.at <= at))
  }
  return { items, bad }
}

function appendIntent(home, item) {
  const file = scopePath(home, item.soul, 'runtime', `intents-${month(item.at)}.jsonl`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  appendJsonl(file, item)
}

function compareId(a, b) {
  const left = String(a.id ?? '')
  const right = String(b.id ?? '')
  return left < right ? -1 : left > right ? 1 : 0
}

function result(soul, state, item, at, why) {
  return { soul, state, intentId: item?.id ?? null, at, why }
}

function reason(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError('运行控制必须带非空 why')
  return value.trim()
}

function time(value) {
  const at = value === undefined ? coreNow() : value
  if (!Number.isFinite(at)) throw new TypeError('时间必须是 epoch ms 数字')
  return at
}

function month(at) {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
}

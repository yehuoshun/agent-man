import fs from 'node:fs'
import path from 'node:path'

import { now as coreNow } from '../core/index.mjs'
import { scopePath, soulName } from '../soul/index.mjs'
import { claim, readJson, writeAtomic } from '../store/index.mjs'
import { adjudicate, readIntents } from './control.mjs'

export async function startConversation(home, input = {}) {
  const soul = soulName(input.soul)
  const at = time(input.at)
  const budget = limit(input.budget, 'budget')
  const maxTurns = limit(input.maxTurns, 'maxTurns')
  const id = await claim(home, 'c', at)
  const all = readBindings(home)
  const binding = {
    id: `c-${id.slice(2)}`, soul, createdAt: at, endedAt: null,
    budget, maxTurns, used: 0, turns: 0, lastReason: 'created',
  }
  all.push(binding)
  await writeBindings(home, all)
  return publicBinding(binding)
}

// 显式 conversationId 是唯一连续对话入口；没有 current-soul / 最近会话回退。
export async function continueConversation(home, input = {}) {
  const id = text(input.conversationId, 'conversationId')
  const at = time(input.at)
  const cost = usage(input.cost)
  const all = readBindings(home)
  const binding = all.find((one) => one.id === id)
  if (!binding) throw new TypeError(`未知 conversationId：${id}`)
  if (binding.endedAt !== null) throw new TypeError(`对话已经结束：${id}（at=${binding.endedAt}）`)
  if (input.soul !== undefined && soulName(input.soul) !== binding.soul) {
    throw new TypeError('收信灵魂与 conversationId 绑定不一致，不能改道')
  }
  const control = adjudicate(readIntents(home, binding.soul, at).items, { soul: binding.soul, now: at })
  let allowed = control.state === 'running'
  let reason = control.why
  if (allowed && binding.turns >= binding.maxTurns) {
    allowed = false
    reason = `轮数预算已用尽：${binding.turns}/${binding.maxTurns}`
  }
  if (allowed && binding.used + cost > binding.budget) {
    allowed = false
    reason = `本轮 cost=${cost} 将超过预算：${binding.used}/${binding.budget}`
  }
  binding.lastReason = allowed ? 'running' : control.state !== 'running' ? control.state : reason
  if (!allowed && (control.state === 'stopped' || control.state === 'killed')) binding.endedAt = at
  if (allowed) {
    binding.turns += 1
    binding.used += cost
  }
  await writeBindings(home, all)
  return {
    allowed, soul: binding.soul, conversationId: id, at, why: reason,
    state: allowed ? 'running' : control.state === 'running' ? 'exhausted' : control.state,
    turns: binding.turns, used: binding.used, budget: binding.budget, maxTurns: binding.maxTurns,
  }
}

export function getConversation(home, id) {
  const found = readBindings(home).find((one) => one.id === text(id, 'conversationId'))
  return found ? publicBinding(found) : null
}

export async function closeConversation(home, id, input = {}) {
  const all = readBindings(home)
  const binding = all.find((one) => one.id === text(id, 'conversationId'))
  if (!binding) throw new TypeError(`未知 conversationId：${id}`)
  binding.endedAt ??= time(input.at)
  binding.lastReason = text(input.why, 'why')
  await writeBindings(home, all)
  return publicBinding(binding)
}

// id 只用于定位精确绑定，绝不参与选择灵魂；没找到就报错，不退回最近会话。
function readBindings(home) {
  const root = path.join(home, 'soul')
  let names = []
  try { names = fs.readdirSync(root, { withFileTypes: true }) } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
  const all = []
  for (const entry of names) {
    if (!entry.isDirectory()) continue
    const file = scopePath(home, entry.name, 'runtime', 'conversations.json')
    const doc = readJson(file)
    if (doc === null) continue
    if (!Array.isArray(doc)) throw new Error(`连续对话绑定损坏：${file}，不猜、不覆盖`)
    for (const one of doc) all.push({ ...one, storageSoul: entry.name })
  }
  return all
}

async function writeBindings(home, all) {
  const groups = new Map()
  for (const one of all) {
    const owner = one.storageSoul ?? one.soul
    if (!groups.has(owner)) groups.set(owner, [])
    groups.get(owner).push(publicBinding(one))
  }
  for (const [owner, bindings] of groups) {
    const file = scopePath(home, owner, 'runtime', 'conversations.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    await writeAtomic(file, `${JSON.stringify(bindings, null, 2)}\n`)
  }
}

function publicBinding(one) {
  const { storageSoul, ...binding } = one
  return binding
}

function limit(value, field) {
  if (value === undefined || value === null) return Number.MAX_SAFE_INTEGER
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${field} 必须是非负安全整数`)
  return value
}

function usage(value) {
  const cost = value ?? 0
  if (!Number.isSafeInteger(cost) || cost < 0) throw new TypeError('cost 必须是非负安全整数')
  return cost
}

function text(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${field} 必须是非空字符串`)
  return value.trim()
}

function time(value) {
  const at = value === undefined ? coreNow() : value
  if (!Number.isFinite(at)) throw new TypeError('时间必须是 epoch ms 数字')
  return at
}

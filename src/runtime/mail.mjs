import fs from 'node:fs'
import path from 'node:path'

import { now as coreNow } from '../core/index.mjs'
import { scopePath, soulName } from '../soul/index.mjs'
import { appendJsonl, claim, readJsonl } from '../store/index.mjs'
import { adjudicate, readIntents } from './control.mjs'
import { closeConversation, continueConversation, getConversation, startConversation } from './route.mjs'

export async function send(home, input = {}) {
  const from = sender(input.from)
  const to = soulName(input.to)
  const text = body(input.text)
  const at = time(input.at)
  const replyTo = optionalId(input.replyTo)
  const original = replyTo === null ? null : findMail(home, replyTo)
  let conversationId = null
  if (replyTo !== null) {
    if (!original || original.op !== 'send') throw new TypeError(`replyTo 原信不存在：${replyTo}`)
    if (from !== original.to || to !== original.from) {
      throw new TypeError('replyTo 路由不合法：回复者必须是原收件人，新收件人必须是原寄件人')
    }
    if (input.conversationId !== original.conversationId) {
      throw new TypeError('conversationId 必须与原信一致，不能改绑另一段对话')
    }
    const binding = getConversation(home, original.conversationId)
    if (!binding || binding.soul !== from) throw new TypeError('原对话不存在或绑定灵魂不一致')
    if (binding.endedAt !== null) throw new TypeError('已结束对话不能回复')
    conversationId = original.conversationId
  }

  // kill 下只留原信与拒绝账，不创建或延续对话。
  const control = adjudicate(readIntents(home, to, at).items, { soul: to, now: at })
  const id = await claim(home, 'l', at)
  if (conversationId === null && control.state !== 'killed') {
    conversationId = (await startConversation(home, {
      soul: to, at, budget: input.budget, maxTurns: input.maxTurns,
    })).id
  }
  const item = {
    id: `l-${id.slice(2)}`, op: 'send', at, from, to, text, replyTo, conversationId,
    delivered: true, decision: control.state, why: control.why,
  }
  appendMail(home, item)
  const projection = scopePath(home, to, 'inbox', month(at))
  fs.mkdirSync(path.dirname(projection), { recursive: true })
  appendJsonl(projection, { ...item, owner: to, scope: 'inbox', legacy: false, path: projection })
  if (control.state === 'stopped') {
    await closeConversation(home, conversationId, { at, why: control.why })
  }
  if (control.state === 'killed' || control.state === 'stopped' || control.state === 'paused') {
    return { item, route: denied(to, conversationId, control, at) }
  }
  const route = await continueConversation(home, { conversationId, at, cost: input.cost })
  return { item, route }
}

export function inbox(home, input = {}) {
  const owner = soulName(input.for ?? input.owner)
  const by = input.by ?? owner
  if (by !== 'boss' && soulName(by) !== owner) throw new TypeError('灵魂不能读取别人的 inbox')
  const root = scopePath(home, owner, 'inbox')
  const items = []
  let bad = 0
  for (const file of monthly(root)) {
    const got = readJsonl(file)
    bad += got.bad
    items.push(...got.items.filter((one) => one.to === owner).map((one) => ({
      ...one, owner, scope: 'inbox', legacy: false, path: file,
    })))
  }
  items.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { owner, scope: 'inbox', items, bad }
}

export function mailLedger(home, input = {}) {
  if (input.by !== 'boss') throw new TypeError('全量寄送信账只有 boss 可读')
  const root = path.join(home, 'state')
  const items = []
  let bad = 0
  for (const file of monthly(root, /^mail-\d{4}-\d{2}\.jsonl$/)) {
    const got = readJsonl(file)
    bad += got.bad
    items.push(...got.items.map((one) => ({
      ...one, owner: one.to, scope: 'inbox', legacy: false, path: file,
    })))
  }
  return { items, bad }
}

export async function markRead(home, input = {}) {
  const owner = soulName(input.for ?? input.owner)
  if (input.by !== owner) throw new TypeError('读取回执只能由收件灵魂本人提交')
  const id = body(input.id)
  const found = inbox(home, { for: owner }).items.find((one) => one.id === id)
  if (!found) throw new TypeError(`这封信不在 ${owner} 的 inbox：${id}`)
  const item = { id: `r-${id}`, op: 'read', ref: id, at: time(input.at), from: owner, to: found.from }
  appendMail(home, item)
  return item
}

function appendMail(home, item) {
  const file = path.join(home, 'state', `mail-${month(item.at)}`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  appendJsonl(file, item)
}

function findMail(home, id) {
  // boss 权限不是路由条件；这里只读原始信账定位一封显式 replyTo。
  let names = []
  try { names = fs.readdirSync(path.join(home, 'state')) } catch (e) {
    if (e && e.code === 'ENOENT') return null
    throw e
  }
  for (const name of names.filter((one) => /^mail-\d{4}-\d{2}\.jsonl$/.test(one)).sort()) {
    const found = readJsonl(path.join(home, 'state', name)).items.find((one) => one.id === id)
    if (found) return found
  }
  return null
}

function denied(soul, conversationId, control, at) {
  return { allowed: false, soul, conversationId, at, state: control.state, why: control.why }
}

function monthly(root, pattern = /^\d{4}-\d{2}\.jsonl$/) {
  try {
    return fs.readdirSync(root).filter((name) => pattern.test(name)).sort().map((name) => path.join(root, name))
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
}

function sender(value) {
  return value === 'boss' ? value : soulName(value)
}

function body(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError('来信 text 必须是非空字符串')
  return value.trim()
}

function optionalId(value) {
  if (value === undefined || value === null) return null
  return body(value)
}

function time(value) {
  const at = value === undefined ? coreNow() : value
  if (!Number.isFinite(at)) throw new TypeError('时间必须是 epoch ms 数字')
  return at
}

function month(at) {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}.jsonl`
}

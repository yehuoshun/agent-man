import fs from 'node:fs'
import path from 'node:path'

import { now as coreNow } from '../core/index.mjs'
import { appendJsonl, claim, readJsonl } from '../store/index.mjs'
import { affectDataFile, privateRecordShards, readableAffectData, readableSelf, scopePath } from './scope.mjs'
import { soulName } from './store.mjs'

const TYPES = new Set(['event', 'memory', 'rule', 'note', 'plan', 'self', 'relationship', 'affect'])
const PRIVATE_TYPE = { event: 'events', memory: 'memory', rule: 'rules', note: 'notes', plan: 'plans' }

export async function share(home, input = {}) {
  const at = time(input.at)
  const from = owner(input.from, 'from')
  const by = actor(input.by)
  const to = recipients(input.to)
  const type = input.type
  if (!TYPES.has(type)) throw new TypeError(`分享 type 不合法：${String(type)}`)
  if (by !== 'boss' && by !== from) throw new TypeError('普通灵魂只能分享自己的记录，转述必须得到 boss 授权')
  if (by === 'boss' && input.authorized !== true) throw new TypeError('boss 转述也必须显式 authorized:true')
  if (to.includes(from)) throw new TypeError('分享接收者不能是来源自己：自己的私有记录本来就可见')

  const id = text(input.id, 'id')
  // 找原记录用的时刻跟这次分享同一个钟：没给 originalAt 就用 at。绝不退回真实时钟——
  // 一旦退回，"零点之后分享昨天的事"会在今天这一天分片里找不到记录，报成"来源主体没有这条"
  // （用例传死的 T 只在白天跑得绿，跨零点就红，那是时钟漏进来的证据）。
  const original = locate(home, from, type, id, input.originalAt ?? at)
  const shareId = await claim(home, 's', at)
  const item = {
    op: 'share', id: shareId, at, from, by, to, type,
    ref: { owner: from, scope: original.scope, id },
    source: {
      owner: from, scope: original.scope, legacy: original.legacy === true, path: original.path,
    },
    text: original.text,
    evidence: original.evidence,
  }
  if (input.supersedes !== undefined) item.supersedes = text(input.supersedes, 'supersedes')
  // 原账与接收者投影均是 append-only；任一失败抛出，不以部分投影宣称成功。
  for (const recipient of to) {
    const file = scopePath(home, recipient, 'shared', month(at))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    appendJsonl(file, item)
  }
  return item
}

export function listShared(home, input = {}) {
  const recipient = owner(input.for ?? input.owner, 'for')
  const actorName = actor(input.by ?? recipient)
  if (actorName !== 'boss' && actorName !== recipient) throw new TypeError('灵魂不能枚举别人的分享')
  const files = monthly(scopePath(home, recipient, 'shared'))
  const records = readAll(files)
  const latest = new Map()
  for (const item of records.items) latest.set(item.id, item)
  const items = []
  for (const item of records.items) {
    if (item.op !== 'share' || !Array.isArray(item.to) || !item.to.includes(recipient)) continue
    const last = latest.get(item.id)
    if (last && last.op === 'revoke' && last.to.includes(recipient)) continue
    items.push({ ...item, owner: recipient, scope: 'shared' })
  }
  // 同一毫秒的并列按 id 码位比，不用 localeCompare：后者受 ICU 版本与语言环境影响，
  // 换台机器、换个 locale，同一份分享账就可能排出不同次序（AGENTS 五的规矩，仓库别处也一样）。
  items.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { owner: recipient, scope: 'shared', items, bad: records.bad }
}

export function revoke(home, input = {}) {
  const recipient = owner(input.for ?? input.owner, 'for')
  const actorName = actor(input.by)
  if (actorName !== 'boss' && actorName !== input.from) throw new TypeError('只有原来源或 boss 可以撤回')
  const id = text(input.id, 'id')
  const visible = listShared(home, { for: recipient, by: 'boss' }).items.find((one) => one.id === id)
  if (!visible) throw new TypeError(`接收者 ${recipient} 当前看不到这条分享：${id}`)
  if (actorName !== 'boss' && actorName !== visible.from) {
    throw new TypeError('非 boss 只能撤回 from 为自己的分享，不能伪造来源')
  }
  const to = recipients(input.to)
  if (to.length !== 1 || to[0] !== recipient || !visible.to.includes(recipient)) {
    throw new TypeError('撤回只能缩小原 to 集合，不能新增接收者')
  }
  const at = time(input.at)
  const item = { op: 'revoke', id, at, by: actorName, from: visible.from, to, type: visible.type }
  const file = scopePath(home, recipient, 'shared', month(at))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  appendJsonl(file, item)
  return item
}

function locate(home, from, type, rawId, at) {
  const id = text(rawId, 'id')
  if (PRIVATE_TYPE[type]) {
    // 按 id 在**全部分片**里找：id 全局唯一，原件住在哪一天/哪一月的片上由它自己的 at 决定，
    // 与"什么时候分享"无关（跨零点分享昨天的事是常态）。只读分享那一刻的那一片，等于要求
    // 调用方额外送 originalAt，否则过了零点就报「来源主体没有这条」——那是时钟漏进判断里。
    for (const shard of privateRecordShards({ home, owner: from }, PRIVATE_TYPE[type])) {
      const found = readJsonl(shard.path).items.find((one) => one.id === id)
      if (!found) continue
      return {
        scope: 'private',
        legacy: shard.legacy === true,
        path: shard.path,
        text: found.fact ?? found.text,
        evidence: Array.isArray(found.evidence?.ids) ? [...found.evidence.ids] : [id],
      }
    }
    throw new TypeError(`来源主体没有这条 ${type}：${id}，不能分享未持有记录`)
  }
  if (type === 'self') {
    const source = readableSelf(home, from)
    let value = null
    try { value = fs.readFileSync(source.path, 'utf8') } catch (e) {
      if (!e || e.code !== 'ENOENT') throw e
    }
    if (value === null || id !== 'self') throw new TypeError('self 分享要求实际存在 self.md，且 id 为 self')
    return { scope: 'self', legacy: source.legacy, path: source.path, text: value, evidence: [id] }
  }
  const affectSource = readableAffectData({ home, owner: from }, at)
  const file = type === 'relationship'
    ? scopePath(home, from, 'relationships', `${id.split(':')[0]}.jsonl`)
    : affectSource
  const found = readJsonl(file).items.find((one) => one.id === id)
  if (!found) throw new TypeError(`来源主体没有这条 ${type}：${id}`)
  return {
    scope: type === 'relationship' ? 'relationships' : 'affect',
    legacy: type === 'affect' && file !== affectDataFile({ home, owner: from }, at),
    path: file,
    text: found.fact ?? found.why,
    evidence: [id],
  }
}

function monthly(root) {
  try {
    return fs.readdirSync(root).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name)).sort()
      .map((name) => path.join(root, name))
  } catch (e) {
    if (e && e.code === 'ENOENT') return []
    throw e
  }
}

function readAll(files) {
  const items = []
  let bad = 0
  for (const file of files) {
    const got = readJsonl(file)
    bad += got.bad
    items.push(...got.items)
  }
  items.sort((a, b) => a.at - b.at)
  return { items, bad }
}

function recipients(value) {
  if (!Array.isArray(value) || value.length === 0) throw new TypeError('分享 to 必须是非空接收者数组')
  const result = [...new Set(value.map((one) => owner(one, 'to')))]
  if (result.some((one) => one === '*' || one === 'all' || one === 'boss')) {
    throw new TypeError('接收者只能是明确灵魂名，不支持广播或 boss 投影')
  }
  return result
}

function owner(value, field) {
  const result = text(value, field)
  // 复用灵魂目录名校验，但不创建目录，也不把当前指针当成授权。
  return soulName(result)
}

function actor(value) {
  const result = text(value, 'by')
  return result === 'boss' ? result : owner(result, 'by')
}

function text(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${field} 必须是非空字符串`)
  return value.trim()
}

function time(value) {
  const at = value === undefined ? coreNow() : value
  if (!Number.isFinite(at)) throw new TypeError('at 必须是 epoch ms 数字')
  return at
}

function month(at) {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}.jsonl`
}

import { DEFAULT_WINDOW_DAYS } from '../core/index.mjs'
import { appendJsonl, readJsonl, validate } from '../store/index.mjs'
import { contextOf, privateDataFile, privateDataShards } from '../soul/index.mjs'
import fs from 'node:fs'
import path from 'node:path'

import {
  eventIndex,
  isLive,
  liveForKey,
  memoryFile,
  nowOf,
  readState,
  requireHome,
  timeOf,
  versionsOf,
} from './shape.mjs'

// 天→毫秒只是单位换算，不是 §10 的常数：30 天窗口的 30 来自 core。
const DAY_MS = 24 * 60 * 60 * 1000

function readOptions(opts, ctx, name) {
  const input = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {}
  if (input.home && !(ctx && ctx.home)) return { opts: {}, ctx: input }
  if (opts !== undefined && (opts === null || typeof opts !== 'object' || Array.isArray(opts))) {
    throw new Error(`${name} 的选项必须是对象（如 { live: false, all: true }）`)
  }
  return { opts: input, ctx }
}

// 读取一律不改盘（design §5）：窗口、存活、key 都只是筛选。
// 默认只给 30 天内还活着的记录；--all 才连窗口和失效版本一起拿出来。
function select(state, opts, ctx) {
  const base = nowOf(ctx)
  const all = opts.all === true
  const since = timeOf(opts.since, base, 'since')
  const until = timeOf(opts.until, base, 'until')
  const live = all ? opts.live === true : opts.live !== false
  const from = since ?? (all ? null : base - DEFAULT_WINDOW_DAYS * DAY_MS)
  let key = null
  if (opts.key !== undefined) {
    if (typeof opts.key !== 'string' || opts.key.trim() === '') {
      throw new Error('key 过滤要给非空槽位名（空串不是"不筛"）')
    }
    key = opts.key.trim()
  }

  let items = state.records.filter((rec) => {
    if (live && !isLive(rec)) return false
    if (from !== null && rec.at < from) return false
    if (until !== null && rec.at > until) return false
    if (key !== null && rec.key !== key) return false
    return true
  })
  items = items.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
  return { items, from, until, live, all }
}

export function ls(opts = {}, ctx = {}) {
  const parsed = readOptions(opts, ctx, 'ls')
  const state = readState(parsed.ctx)
  const view = select(state, parsed.opts, parsed.ctx)
  return {
    items: view.items,
    skipped: state.skipped,
    since: view.from,
    until: view.until,
    live: view.live,
    all: view.all,
  }
}

// design §7 里这一层叫 list；简报叫 ls。两个名字都给，行为是同一个。
export function list(opts = {}, ctx = {}) {
  return ls(opts, ctx)
}

// 情景层按天分片（design §3）：跨天必须合读，否则"昨天那条"会在今天的窗口里凭空不见。
// events(home, { from, to }) → { items, bad }：窗口是 [from, to] 两端都含，
// 分片名只做粗筛，精确到毫秒的窗口在这里再判一次；坏行（JSON 坏了或过不了 schema）
// 跳过并计数，由调用方用 "! " 报出去——一行坏掉不该让整份情景读不出来。
export function events(home, opts = {}) {
  const input = typeof home === 'string' ? home : { ...home, ...opts }
  const since = boundOf(opts.from, 'from')
  const until = boundOf(opts.to, 'to')
  const items = []
  let bad = 0

  for (const source of privateDataShards(input, 'events')) {
    const got = readJsonl(source.path)
    bad += got.bad
    for (const rec of got.items) {
      if (!validate('events', rec).ok) {
        bad += 1
        continue
      }
      // 窗口外的行不算坏：它只是不在这次问的区间里。
      if (since !== null && rec.at < since) continue
      if (until !== null && rec.at > until) continue
      items.push(rec)
    }
  }
  // 只认 at 的数字差（AGENTS 五）；同一毫秒保留文件内次序，不另编序号。
  items.sort((a, b) => a.at - b.at)
  return { items, bad }
}

function boundOf(value, what) {
  if (value === undefined || value === null) return null
  if (!Number.isFinite(value)) {
    throw new Error(`events 的 ${what} 只能是有限数字（epoch ms），拿到的是 ${String(value)}`)
  }
  return value
}

// 字面搜索（简报）：不降维、不做语义相似度，只问 fact 里有没有这个子串。
// 大小写折叠只为 ASCII 好用；中文没有大小写，折叠不改变"逐字"这件事。
export function find(query, opts = {}, ctx = {}) {
  const parsed = readOptions(opts, ctx, 'find')
  if (typeof query !== 'string' || query.trim() === '') {
    throw new Error('find 需要一个非空查询：空查询会把整库倒出来，那不是搜索')
  }
  const needle = query.trim().toLowerCase()
  const state = readState(parsed.ctx)
  const view = select(state, parsed.opts, parsed.ctx)
  const items = view.items.filter((rec) => rec.fact.toLowerCase().includes(needle))
  return { items, skipped: state.skipped, query: query.trim(), live: view.live, all: view.all }
}

// 一条记录 + 它的证据 + 它所在槽位的版本链（按 at 升序，人读得懂先后）。
// id 查得到就用 id；查不到再当 key 查——key 有多个活记录就是冲突，直接报错不挑一条。
export function show(idOrKey, ctx = {}) {
  requireHome(ctx)
  if (typeof idOrKey !== 'string' || idOrKey.trim() === '') {
    throw new Error('show 需要记录 id 或槽位名')
  }
  const wanted = idOrKey.trim()
  const state = readState(ctx)
  let record = state.records.find((rec) => rec.id === wanted) ?? null
  if (record === null) {
    const live = liveForKey(state.records, wanted)
    if (live.length > 1) {
      throw new Error(`槽位「${wanted}」有 ${live.length} 条活记录（冲突）：先 memory ls --key 看清再指定 id`)
    }
    record = live[0] ?? null
  }
  if (record === null) {
    return { record: null, evidence: [], chain: [], skipped: state.skipped }
  }

  const events = eventIndex(ctx)
  const evidence = record.evidence.ids.map((id) => ({ id, found: events.index.has(id) }))
  const chain = versionsOf(state.records, record.key)
    .slice()
    .sort((a, b) => a.at - b.at)
    .map((rec) => ({
      id: rec.id,
      at: rec.at,
      fact: rec.fact,
      imp: rec.imp,
      from: rec.from,
      to: rec.to,
      by: rec.by,
      live: isLive(rec),
    }))
  return { record, evidence, chain, skipped: state.skipped + events.skipped }
}

// 证据指向不存在的事件（简报）：只报出来给 audit 用，绝不自动删、不自动补。
// 失效记录也查——否则"坏证据"会随着记录失效一起被忘掉。
export function orphan(ctx = {}) {
  requireHome(ctx)
  const state = readState(ctx)
  const events = eventIndex(ctx)
  const items = []
  for (const rec of state.records) {
    const missing = rec.evidence.ids.filter((id) => !events.index.has(id))
    if (missing.length === 0) continue
    items.push({ id: rec.id, key: rec.key, fact: rec.fact, live: isLive(rec), missing })
  }
  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return { items, skipped: state.skipped + events.skipped }
}

// —— 复述记账（design §5）——
// 被选进摘要的结论 seen +1，"这条我说过几次"才有出处。它住在读路径上而不是单独一个文件：
// 它要判断的正是"这个 id 现在解析成哪一条"——那是 show 的知识；写出去的东西也只是
// 同一条记录的一份副本（at 照抄），落在 memory.jsonl 的既有序里。原先它住在 digest/seen.mjs，
// 可它写的是 memory 自己的行，放在上一层等于让"一条记录长什么样"多一份白名单副本。

// markSeen(home, { ids, at }) → 谁记上了、谁没记上、为什么。
// 只记在结论上：情景是发生过的事，没有人在复述它——给它 +1 等于把"我又提了一次"
// 算成"它发生得更多"，那是两件事。
// ids 去重：同一个 id 记两次就是 seen +2，而它只在这一屏里被复述了一次。
export function markSeen(home, opts = {}) {
  const input = contextOf(home)
  const at = nowOf({ now: opts.at })
  const marked = []
  const skipped = []
  const failed = []

  for (const id of uniqueIds(opts.ids)) {
    const found = show(id, { ...input, now: at })
    const rec = found.record
    if (rec === null) {
      skipped.push({ id, why: '这条结论已经找不到了：不 +1，也不替它补一条记录' })
      continue
    }
    if (rec.id !== id) {
      skipped.push({ id, why: `这个 id 查到的是槽位「${rec.id}」，不是同一条：只认 id，不猜` })
      continue
    }
    if (rec.to !== null) {
      skipped.push({ id, why: '这条结论已被取代（to 非空）：复述不算在失效版本上' })
      continue
    }
    try {
      const file = privateDataFile(input, 'memory')
      fs.mkdirSync(path.dirname(file), { recursive: true })
      appendJsonl(file, bumpSeen(rec))
      marked.push(id)
    } catch (err) {
      // 盘写失败既不能装作记上了，也不该让整个摘要消失：说清哪条没记上，由调用方报出去。
      failed.push({ id, why: `seen 没能落盘：${err && err.message ? err.message : String(err)}` })
    }
  }

  return { marked, skipped, failed }
}

// 副本逐字段抄，不展开成 {...rec}：多一个字段 inspectRecord 会当坏行跳过（FIELDS 是白名单），
// 那这条记录下次读出来就凭空消失了——抄全字段比抄得短要紧。
// at 也照抄旧行：同 id 同 at 的副本，readState 按"同 at 后写赢"取新版，原行逐字不动。
function bumpSeen(rec) {
  return {
    id: rec.id,
    at: rec.at,
    key: rec.key,
    fact: rec.fact,
    imp: rec.imp,
    from: rec.from,
    to: rec.to,
    by: rec.by,
    evidence: { ids: [...rec.evidence.ids], from: rec.evidence.from, to: rec.evidence.to },
    seen: rec.seen + 1,
  }
}

function uniqueIds(ids) {
  const list = Array.isArray(ids) ? ids : []
  const seen = new Set()
  const out = []
  for (const id of list) {
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

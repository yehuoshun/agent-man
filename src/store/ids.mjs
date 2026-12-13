import fs from 'node:fs'
import path from 'node:path'

import { dayKey, now } from '../core/index.mjs'

// 前缀与记录类型一一对应（design §4）：e 情景、m 结论、r 规矩、n 便条、p 日程。
const PREFIXES = new Set(['e', 'm', 'r', 'n', 'p', 's', 'l', 'c', 'i'])
// 并发抢号时每次撞车只前进一格，所以次数要给够：20 个一起抢，最后一个最坏撞 19 次。
const CLAIM_TRIES = 64

// 号不是"数出来"的，是"抢"出来的：先猜一个空位，再用 wx（O_EXCL）去建文件，
// 建成了才算数。按"现有几条 +1"算号在并发下必然重号，而重号会静默覆盖一条记忆——
// 那是本仓库唯一不能出错的地方（AGENTS 五）。
// 用异步：抢号的价值全在真并发上，await 让同进程的 20 个 claim() 真的会交错。
export async function claim(homeDir, prefix, at = now(), opts = {}) {
  if (!PREFIXES.has(prefix)) {
    throw new Error(`发号前缀只能是 ${[...PREFIXES].join(' / ')}，拿到的是 ${String(prefix)}`)
  }
  const dir = path.join(homeDir, 'state', 'ids')
  // 只保证自己的目录在，不替整个数据目录做初始化：schema.json 是 ensure 的事。
  fs.mkdirSync(dir, { recursive: true })
  // 号里的日期跟分片名用同一个日界（design §15 的 clock.dayStart），否则一条记忆的 id
  // 说 14 号、它所在的分片叫 13 号，两个日期各有各的道理，读的人只能猜。
  const head = `${prefix}-${dayKey(at, { dayStart: opts.dayStart ?? 0 }).replace(/-/g, '')}-`
  let seq = (await maxSeq(dir, head)) + 1

  for (let tries = 0; tries < CLAIM_TRIES; tries += 1) {
    const id = `${head}${pad(seq)}`
    // 自检：补零只许加宽，不许改数值。哪天有人把 pad 写成"固定两位截断"，第 105 个号就会
    // 跟第 5 个号同名，而 wx 只会一次次 EEXIST，最后报一句"抢号失败"——
    // 错误现场和病灶中间隔着 64 次重试，谁也不认得出是自己。
    if (Number(id.slice(head.length)) !== seq) {
      throw new Error(`发号自检没过：${id} 读回来不是第 ${seq} 号（序号补零不许截断）`)
    }
    try {
      const handle = await fs.promises.open(path.join(dir, id), 'wx')
      await handle.close()
      return id
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e
      seq += 1
    }
  }
  throw new Error(`抢号失败：${head}* 连续 ${CLAIM_TRIES} 次都被人先占了（state/ids/ 是否需要清理？）`)
}

// 只是选个起点，不做权威：起点猜小了大不了多撞几次，猜大了一点不影响正确性。
async function maxSeq(dir, head) {
  let names = []
  try {
    names = await fs.promises.readdir(dir)
  } catch (e) {
    if (e && e.code === 'ENOENT') return 0
    throw e
  }
  let max = 0
  for (const name of names) {
    if (!name.startsWith(head)) continue
    const tail = name.slice(head.length)
    if (!/^\d+$/.test(tail)) continue
    const n = Number(tail)
    if (n > max) max = n
  }
  return max
}

// 只补到两位起步，之后按需变宽：99 之后是 '100'。宽度不定，所以 id 的字典序**不承诺**
// 等于发号顺序（'…-99' > '…-105'）。这不是缺陷：全仓没有任何判断靠 id 的码位序，
// 排序主键一律是 `at`，要顺序就按序号解析（Number(tail)）或按 `at` 排（AGENTS 五）。
// 唯一不能让步的是**绝不截断**：截成两位，第 105 个号就会跟第 5 个号同名，
// wx 抢号只会一路 EEXIST，最后报一句"抢号失败"——现场离病灶隔了 64 次重试。
function pad(n) {
  return n < 10 ? `0${n}` : String(n)
}

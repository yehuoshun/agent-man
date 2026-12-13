// audit trace（design §6）：把 digest 落的摘要账倒着读一遍，最近那次在最前。
// 只读：账本由 digest 写（design §5 末尾"读命令一律不写盘"），这一层没有 appendJsonl 的入口。
import { AUDIT_LIMIT } from '../core/index.mjs'
import { readJsonl, validate } from '../store/index.mjs'
import { auditShards, contextOf } from '../soul/index.mjs'

// --limit 的缺省收在 core（§10 的 AUDIT_LIMIT）：trace 与 timeline 用同一个数，
// 不然两个读命令会慢慢长出两套口径。

// now 收下不用：这本账按 at 倒序读，没有窗口、没有衰减，解释时间只会多出一个口径
// （AGENTS 二·3 只让 core/time 解释时间，这里连解释都不需要）。签名与 timeline/orphan 对齐。
export function trace({ home, now, limit } = {}) {
  const dir = dataHome(home)
  const cap = capOf(limit)
  const rows = []
  let skipped = 0

  // 分片按月（design §3）：跨月必须一起读，否则上次月的账会"凭空消失"。
  // 全仓口径（§17.1.4）：根旧布局与每个灵魂的私有分片一起读。命名灵魂的摘要账写在
  // soul/<owner>/private/ 下，只读根目录会让 boss 对着真实存在的账本说"还没有摘要账本"。
  for (const shard of auditShards(dir, 'trace')) {
    const { items, bad } = readJsonl(shard.file)
    skipped += bad
    for (const rec of items) {
      const one = shapeOf(rec)
      if (one === null) {
        skipped += 1
        continue
      }
      // 每条都要看得出这笔账属于谁、从哪来（§17.1.4、§17.9-1）。根旧布局读完算 default 的
      // 私有账（§17.8），legacy 说清这一行是从旧根路径读来的；新分片一律 false，不省略这一格：
      // 少一格读者就得靠"有没有这个键"猜年份，两套形状只会让上面多一个分支。
      rows.push({ ...one, owner: shard.owner, scope: shard.scope, legacy: shard.legacy })
    }
  }

  // 只认 a.at - b.at 的数字差（AGENTS 五）：字符串比较在跨年时会把 2026-12 排到 2027-01 后面。
  // 同一毫秒保留"分片顺序 + 文件里的先后"：分片已按路径码位排过，同一份数据读两次给同一顺序。
  rows.sort((a, b) => b.at - a.at)
  return { items: rows.slice(0, cap), total: rows.length, limit: cap, skipped }
}

// 一条账合不合法只问 schema：store 是唯一知道"一条记录长什么样"的地方，
// 同一份形状在两处各写一遍，早晚会有一处漏改（第 1 项就是来收这个口的）。
// 判过形状之后这一层只做投影：交出 design §4 那六格，账本里多写的字段不往上层流
// ——渲染是 view 的事，audit 夹带私货只会让上面多一个口径。
function shapeOf(rec) {
  if (!validate('trace', rec).ok) return null
  const one = {
    at: rec.at,
    budget: rec.budget,
    used: rec.used,
    header: rec.header,
    kept: rec.kept,
    dropped: rec.dropped,
  }
  // 缺格的账读不出"预算用掉多少"，留着只会被当成 0：宁可不读，也不替它补一个数。
  for (const value of Object.values(one)) {
    if (value === undefined) return null
  }
  return {
    at: one.at,
    budget: one.budget,
    used: one.used,
    header: one.header,
    kept: [...one.kept],
    dropped: one.dropped.map(({ id, reason }) => ({ id, reason })),
  }
}

// limit 只认非负整数：--limit 0 是"给我看看总数但不列条目"，-1 和 1.5 是打错了，直接说清楚。
function capOf(value) {
  if (value === undefined || value === null) return AUDIT_LIMIT
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`trace 的 limit 只能是非负整数，拿到 ${String(value)}（缺省 ${AUDIT_LIMIT}）`)
  }
  return value
}

function dataHome(home) {
  const dir = typeof home === 'string' ? home.trim() : home
  if (dir === undefined || dir === null || (typeof dir === 'string' && dir === '')) {
    throw new Error('trace 需要一个数据目录：home 为空（应由调用方从 AGENT_MAN_HOME 解析）')
  }
  return contextOf(dir)
}

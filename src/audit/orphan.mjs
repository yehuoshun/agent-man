// audit orphan（design §6）：结论的证据指向不存在的事件——只报出来，不删、不补、不改。
// 判定住在 memory（只有它知道"哪条事件算存在"，见 design §4 的 evidence/ids）；这里只是
// audit 的命名空间：CLI 问 audit 就能拿到，不必知道该去翻哪一层。
import { orphan as memoryOrphan } from '../memory/index.mjs'
import { auditOwners, contextOf } from '../soul/index.mjs'

export function orphan({ home } = {}) {
  const dir = dataHome(home)
  const items = []
  let skipped = 0

  // 全仓口径（§17.1.4）：default 扫一遍，每个灵魂再各扫一遍。命名灵魂的结论落在
  // `soul/<owner>/private/memory.jsonl`，只扫根文件会让 boss 以为那些灵魂没有孤立结论
  // ——孤立结论是"证据没了就该失效"的那种毛病，漏报比误报更糟。
  // 读哪些主体只看 `soul/` 下有哪些目录：当前灵魂是读写缺省，不是读取授权（§17.2 末段）。
  // 根旧布局不另扫一趟：它就是 default 的私有账（§17.8），default 那趟回落读根 `memory.jsonl`，
  // 再补一趟会让同一条孤立结论报两遍。
  for (const space of spacesOf(dir)) {
    const got = memoryOrphan(space)
    skipped += got.skipped
    // 每条都要看得出属于谁、从哪来（§17.1.4、§17.9-1）。
    for (const one of got.items) items.push({ ...one, owner: space.owner, scope: 'private' })
  }

  // 顺序与 memory.orphan 内部一致（id 码位升序），同一份数据读两次给同一次序；
  // 同一 id 不会来自两个灵魂（id 由 state/ids 统一发号），并列时按 owner 码位序兜底。
  items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
    (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0))
  return { items, skipped }
}

// 审计要读的主体：default 一个（§17.8：根旧布局就是它的私有账），加上 `soul/` 下每个命名
// 灵魂。当前 owner 不参与——全仓审计不因"当前绑定了谁"而缩小范围。
function spacesOf(dir) {
  return ['default', ...auditOwners(dir)].map((owner) => ({ home: dir.home, owner }))
}

function dataHome(home) {
  const dir = typeof home === 'string' ? home.trim() : home
  if (dir === undefined || dir === null || (typeof dir === 'string' && dir === '')) {
    throw new Error('orphan 需要一个数据目录：home 为空（应由调用方从 AGENT_MAN_HOME 解析）')
  }
  return contextOf(dir)
}

// cli 门面：bin 只认这一层。将来 cli 里加文件，入口与用例都不用改（AGENTS 四）。
// TABLE / resolve 也走门面导出：--help 与命令表的互锁用例要对着命令表断言，不该跨目录深挖 registry.mjs。
export { main } from './main.mjs'
export { TABLE, resolve } from './registry.mjs'

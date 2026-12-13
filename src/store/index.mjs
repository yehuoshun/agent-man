// store 门面：跨目录只准 import 这一层（AGENTS 四），具体文件住在同层。
export { VERSION, validate, checkHome } from './schema.mjs'
export { home, ensure, ensureState, eventsFile, stateFile, listShards, metaFile } from './paths.mjs'
export { claim } from './ids.mjs'
export { appendJsonl, assertLanded, readJsonl, writeAtomic, readJson } from './append.mjs'

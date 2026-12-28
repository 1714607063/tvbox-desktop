import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DanmuItem } from '@shared/danmu'
import { MAX_DANMU_BYTES, parseDanmu } from './danmuParser'

const LIFETIME = 12 * 3600 * 1000
const MAX_CACHE = 64 * 1024 * 1024

/** 只管理独立缓存目录内本模块创建的文件。 */
export function createDanmuCache(folder: string) {
  const file = (key: string) => join(folder, createHash('sha256').update(key).digest('hex') + '.json')
  async function prune() {
    const names = (await readdir(folder)).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
    const entries = await Promise.all(names.map(async name => {
      const path = join(folder, name)
      const info = await stat(path).catch(() => undefined)
      return { path, size: info?.size ?? 0, modified: info?.mtimeMs ?? 0 }
    }))
    let bytes = 0
    for (const entry of entries.sort((a, b) => b.modified - a.modified)) {
      bytes += entry.size
      if (bytes > MAX_CACHE || Date.now() - entry.modified > LIFETIME) {
        await unlink(entry.path).catch(() => {})
      }
    }
  }

  return {
    async read(key: string): Promise<DanmuItem[] | undefined> {
      try {
        const path = file(key)
        const info = await stat(path)
        if (Date.now() - info.mtimeMs <= LIFETIME && info.size <= MAX_DANMU_BYTES) {
          return parseDanmu(await readFile(path, 'utf8'))
        }
      } catch { /* 缺失、过期、损坏都可以重新获取 */ }
      return undefined
    },
    async save(key: string, items: DanmuItem[]) {
      if (!items.length) return
      const target = file(key)
      const tmp = target + '.' + randomUUID() + '.tmp'
      try {
        const text = JSON.stringify(items)
        if (Buffer.byteLength(text) > MAX_DANMU_BYTES) return
        await mkdir(folder, { recursive: true })
        await writeFile(tmp, text, { flag: 'wx' })
        await rename(tmp, target)
        await prune()
      } catch {
        await unlink(tmp).catch(() => {})
      }
    }
  }
}

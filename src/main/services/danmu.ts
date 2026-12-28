import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { DanmuItem, DanmuTrack } from '@shared/danmu'
import { cleanDanmuText, MAX_DANMU_BYTES, MAX_DANMU_COUNT, MAX_IMPORTED_TEXT, parseDanmu } from './danmuParser'

async function readText(path: string, maxBytes: number): Promise<string> {
  const file = await open(path, 'r')
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('请选择不超过 ' + maxBytes / 1024 / 1024 + ' MiB 的弹幕文件')
    const bytes = await file.readFile()
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new InvalidContent('请将弹幕文件转为 UTF-8 编码')
    }
  } finally {
    await file.close()
  }
}

class InvalidContent extends Error {}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function savedItem(item: DanmuItem): DanmuItem {
  if (!item || typeof item.text !== 'string' || !Number.isFinite(item.time) || item.time < 0 ||
    ![0, 1, 2].includes(item.mode) || typeof item.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(item.color)) {
    throw new InvalidContent('弹幕格式无效')
  }
  const text = cleanDanmuText(item.text)
  if (!text || text.length > MAX_IMPORTED_TEXT) throw new InvalidContent('弹幕内容无效')
  return { time: item.time, text, color: item.color.toLowerCase(), mode: item.mode }
}

async function readTrack(path: string): Promise<DanmuTrack> {
  try {
    // 规范化的 JSON 比原始文件大，尤其是紧凑的 XML 和弹弹play 格式。
    const data = JSON.parse(await readText(path, 32 * 1024 * 1024))
    if (!Array.isArray(data?.items) || data.items.length > MAX_DANMU_COUNT) return { imported: [], damaged: true }
    const track: DanmuTrack = { imported: data.items.map(savedItem) }
    if (typeof data.fileName === 'string') track.fileName = basename(data.fileName)
    return track
  } catch (error) {
    if (missing(error)) return { imported: [] }
    if (error instanceof InvalidContent || error instanceof SyntaxError) return { imported: [], damaged: true }
    // 读写错误不能误报为数据损坏，避免提示用户删除有效文件。
    throw error
  }
}

export function createDanmuStore(directory: string) {
  const pending = new Map<string, Promise<DanmuTrack>>()

  // 同一集串行处理，避免旧的导入结果覆盖后续操作。
  async function withTrack(key: string, task: (path: string) => Promise<DanmuTrack>): Promise<DanmuTrack> {
    if (typeof key !== 'string' || !key.trim() || key.length > 4096) throw new Error('无效的弹幕剧集标识')
    const path = join(directory, createHash('sha256').update(key).digest('hex') + '.imported.json')
    const previous = pending.get(path) ?? Promise.resolve()
    const current = previous.catch(() => {}).then(() => task(path))
    pending.set(path, current)
    try {
      return await current
    } finally {
      if (pending.get(path) === current) pending.delete(path)
    }
  }

  return {
    get(key: string): Promise<DanmuTrack> {
      return withTrack(key, readTrack)
    },
    importFile(key: string, file: string): Promise<DanmuTrack> {
      return withTrack(key, async path => {
        if (!['.xml', '.json'].includes(extname(file).toLowerCase())) throw new Error('请选择 XML 或 JSON 弹幕文件')
        const items = parseDanmu(await readText(file, MAX_DANMU_BYTES))
        const fileName = basename(file)
        await mkdir(directory, { recursive: true })
        const tmp = path + '.' + randomUUID() + '.tmp'
        try {
          await writeFile(tmp, JSON.stringify({ items, fileName }), { encoding: 'utf8', flag: 'wx' })
          await rename(tmp, path)
        } catch (error) {
          await unlink(tmp).catch(() => {})
          throw error
        }
        return { imported: items, fileName }
      })
    },
    clear(key: string): Promise<DanmuTrack> {
      return withTrack(key, async path => {
        try {
          await unlink(path)
        } catch (error) {
          if (!missing(error)) throw error
        }
        return { imported: [] }
      })
    }
  }
}

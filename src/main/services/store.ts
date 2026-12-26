import { app } from 'electron'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'

/**
 * 极简 JSON 文件存储：内存缓存 + 防抖落盘。
 * 不引入原生数据库模块，保证 clone 下来就能跑。
 */

const memory = new Map<string, unknown>()
const dirty = new Set<string>()
const timers = new Map<string, NodeJS.Timeout>()
const writing = new Map<string, Promise<void>>()
const DEBOUNCE_MS = 200

function fileOf(name: string): string {
  return join(app.getPath('userData'), `${name}.json`)
}

export async function readStore<T>(name: string, fallback: T): Promise<T> {
  if (memory.has(name)) return memory.get(name) as T
  try {
    const text = await fs.readFile(fileOf(name), 'utf-8')
    const data = JSON.parse(text) as T
    memory.set(name, data)
    return data
  } catch {
    memory.set(name, fallback)
    return fallback
  }
}

export function writeStore<T>(name: string, data: T): void {
  memory.set(name, data)
  dirty.add(name)
  const old = timers.get(name)
  if (old) clearTimeout(old)
  timers.set(
    name,
    setTimeout(() => {
      void flushStore(name)
    }, DEBOUNCE_MS)
  )
}

// 同一个文件只有一个写入者。写入期间的修改在上次 rename 完成后再落盘。
async function writePending(name: string): Promise<void> {
  while (dirty.delete(name)) {
    clearTimeout(timers.get(name))
    timers.delete(name)
    try {
      await fs.mkdir(app.getPath('userData'), { recursive: true })
      const file = fileOf(name)
      await fs.writeFile(`${file}.tmp`, JSON.stringify(memory.get(name), null, 2), 'utf-8')
      await fs.rename(`${file}.tmp`, file)
    } catch (cause) {
      dirty.add(name)
      throw new Error(`保存 ${name}.json 失败`, { cause })
    }
  }
}

function flushFile(name: string): Promise<void> {
  const active = writing.get(name)
  if (active) return active
  const task = writePending(name).finally(() => writing.delete(name))
  writing.set(name, task)
  return task
}

function pendingFiles(): string[] {
  return [...new Set([...dirty, ...writing.keys()])]
}

export async function flushStore(name?: string): Promise<void> {
  await Promise.all((name ? [name] : pendingFiles()).map(n =>
    flushFile(n).catch(err => console.error('[store]', err))
  ))
}

/** 更新前等待所有文件，包括等待期间新增的写入。任一失败都中止交接，允许重试。 */
export async function flushForUpdate(): Promise<void> {
  while (dirty.size || writing.size) {
    const results = await Promise.allSettled(pendingFiles().map(flushFile))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw new Error(`${failed.reason.message}，更新已中止，请重试`, { cause: failed.reason })
  }
}

/** 供调试与「打开数据目录」使用 */
export function storePath(name: string): string {
  return fileOf(name)
}

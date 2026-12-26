import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, open, rename, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { RELEASE_REPO, RELEASES_URL, type UpdateAsset } from '@shared/update'
import { fastestProxy, type ProxyFetch } from './updateProxy'

const MiB = 1024 * 1024
const CONNECTIONS = 4
const HOSTS = new Set([
  'github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com'
])
type Progress = (percent: number, bytesPerSecond?: number, route?: string) => void
class RetryableError extends Error {}

/** 每次跳转重新校验目标。临时下载地址只在本次任务中复用。 */
async function fetchAsset(url: string, signal: AbortSignal, range?: string, api?: string) {
  const headers: Record<string, string> = { 'User-Agent': 'TVBox-Desktop-Updater', 'Accept-Encoding': 'identity' }
  if (range) headers.Range = range
  for (let i = 0; i < 5; i++) {
    const target = new URL(url)
    const viaApi = target.href === api
    if (target.protocol !== 'https:' || (!viaApi && !HOSTS.has(target.host)) || target.username || target.password) {
      throw new Error('下载地址不属于项目发布站点')
    }
    // 只给 GitHub 主站获取跳转的步骤设短超时，不能中断已经开始的文件传输。
    const fallback = i === 0 && target.host === 'github.com' && api
    const connect = new AbortController()
    const timer = fallback ? setTimeout(() => connect.abort(), 2500) : undefined
    let res: Response
    try {
      res = await fetch(target, {
        headers: viaApi ? { ...headers, Accept: 'application/octet-stream' } : headers,
        redirect: 'manual', signal: fallback ? AbortSignal.any([connect.signal, signal]) : signal
      })
    } catch (err) {
      signal.throwIfAborted()
      if (fallback) {
        url = fallback
        continue
      }
      throw new RetryableError('下载连接中断，请重试', { cause: err })
    } finally {
      clearTimeout(timer)
    }
    if (res.ok) return { res, url: target.href }
    await res.body?.cancel()
    if (fallback && (res.status === 408 || res.status >= 500)) {
      url = fallback
      continue
    }
    if (res.status === 408 || res.status >= 500) throw new RetryableError(`下载失败（HTTP ${res.status}）`)
    if (i === 0 && target.host.endsWith('.githubusercontent.com') && [401, 403].includes(res.status)) {
      throw new RetryableError('下载链接已过期，请重试')
    }
    const location = res.headers.get('location')
    if (!location || ![301, 302, 303, 307, 308].includes(res.status)) throw new Error(`下载失败（HTTP ${res.status}）`)
    url = new URL(location, target).href
  }
  throw new Error('下载重定向次数过多')
}

function progressMeter(total: number, report: Progress, route: string, offset = 0) {
  let percent = Math.min(99, Math.floor(offset * 100 / total))
  let sampleAt = performance.now()
  let sampleBytes = offset
  report(percent, undefined, route)
  let speed: number | undefined
  return (received: number) => {
    const next = Math.min(99, Math.floor(received * 100 / total))
    const now = performance.now()
    const elapsed = now - sampleAt
    if (next === percent && elapsed < 750) return
    if (elapsed >= 750) {
      speed = Math.round((received - sampleBytes) * 1000 / elapsed)
      sampleAt = now
      sampleBytes = received
    }
    percent = next
    report(next, speed, route)
  }
}

async function transferOfficial(asset: UpdateAsset, path: string, cancel: AbortSignal, report: Progress, offset: number): Promise<void> {
  const stop = new AbortController()
  const signal = AbortSignal.any([cancel, stop.signal])
  let reportProgress = progressMeter(asset.size, report, 'GitHub 官方', offset)
  const api = asset.id && Number.isSafeInteger(asset.id) && asset.id > 0
    ? `https://api.github.com/repos/${RELEASE_REPO}/releases/assets/${asset.id}` : undefined
  const partSize = Math.min(4 * MiB, Math.ceil(asset.size / CONNECTIONS))
  let ranged = offset > 0 || asset.size >= 8 * MiB
  let endpoint = asset.url
  let next = offset
  let received = offset
  const others: Promise<void>[] = []

  // 区间为 [start, end)，每次只从已成功写入的下一个字节续传。
  async function part(output: FileHandle, start: number, end: number): Promise<void> {
    let position = start
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      const idle = new AbortController()
      const timeout = setTimeout(() => idle.abort(), 45_000)
      const before = received
      // 其它连接明显更快时，只补传落后分段的剩余内容。
      const requestStart = position
      const slow = ranged && attempt === 0 ? setTimeout(() => {
        const written = position - requestStart
        const otherBytes = received - before - written
        if (end - position >= MiB && otherBytes > Math.max(2 * MiB, written * 12)) idle.abort()
      }, 12_000) : undefined
      const requestSignal = AbortSignal.any([signal, idle.signal])
      try {
        const range = ranged ? `bytes=${position}-${end - 1}` : undefined
        // 重试时重新获取发布地址，避免继续使用过期的临时签名。
        const { res, url } = await fetchAsset(attempt ? asset.url : endpoint, requestSignal, range, api)
        if (ranged && res.status === 200 && start === offset && !others.length) {
          // 服务端忽略 Range，沿用这次整包响应，不另开连接。
          if (position) {
            await output.truncate(0)
            position = received = 0
            reportProgress = progressMeter(asset.size, report, 'GitHub 官方')
          }
          ranged = false
          next = end = asset.size
        }
        if (ranged) {
          const expected = `bytes ${position}-${end - 1}/${asset.size}`
          if (res.status !== 206 || res.headers.get('content-range') !== expected ||
              (res.headers.get('content-encoding') || 'identity') !== 'identity') {
            throw new Error('更新包分段范围异常，请重试')
          }
        } else if (res.status !== 200) throw new Error('更新包响应异常')
        if (!res.body) throw new Error('下载内容为空')
        if (ranged) endpoint = url
        if (ranged && start === offset && !others.length && next < asset.size) {
          // 首个 GET 同时探测分段能力并下载第一段，后续连接沿用当前下载线路。
          for (let i = 1; i < CONNECTIONS; i++) others.push(worker(false))
        }
        const reader = res.body.getReader()
        const abort = (): void => { void reader.cancel().catch(() => {}) }
        requestSignal.addEventListener('abort', abort, { once: true })
        try {
          while (true) {
            requestSignal.throwIfAborted()
            const { value, done } = await reader.read().catch(err => {
              throw new RetryableError('下载连接中断，请重试', { cause: err })
            })
            requestSignal.throwIfAborted()
            if (done) break
            timeout.refresh()
            if (position + value.byteLength > end) throw new Error('安装包大小异常')
            for (let offset = 0; offset < value.byteLength;) {
              const { bytesWritten } = await output.write(value, offset, value.byteLength - offset, position)
              if (!bytesWritten) throw new Error('更新包写入失败')
              offset += bytesWritten
              position += bytesWritten
              received += bytesWritten
              reportProgress(received)
            }
          }
        } finally {
          requestSignal.removeEventListener('abort', abort)
          reader.releaseLock()
        }
        if (position !== end) throw new RetryableError('更新包长度校验失败，请重试')
        return
      } catch (err) {
        signal.throwIfAborted()
        const failure = idle.signal.aborted ? new RetryableError('下载超时，请重试') : err
        if (!(failure instanceof RetryableError) || attempt >= 2 || position === end || (!ranged && position > 0)) {
          throw failure
        }
      } finally {
        clearTimeout(timeout)
        clearTimeout(slow)
        idle.abort()
      }
      await delay(250 * 2 ** attempt, undefined, { signal })
    }
  }

  async function worker(first: boolean): Promise<void> {
    try {
      const output = await open(path, first && !offset ? 'wx' : 'r+')
      try {
        while (!signal.aborted && next < asset.size) {
          const start = next
          next = ranged ? Math.min(start + partSize, asset.size) : asset.size
          await part(output, start, next)
        }
      } finally {
        await output.close()
      }
    } catch (err) {
      stop.abort(err)
    }
  }

  await worker(true)
  await Promise.all(others)
  signal.throwIfAborted()
}

async function transferProxy(
  asset: UpdateAsset, path: string, signal: AbortSignal, report: Progress, request: ProxyFetch
): Promise<number> {
  report(0, undefined, '测速中')
  const selected = await fastestProxy(asset, signal, request)
  if (!selected) return 0
  let received = 0
  try {
    const progress = progressMeter(asset.size, report, selected.host)
    const output = await open(path, 'wx')
    try {
      const stream = selected.stream()
      while (true) {
        // 仅线路故障触发回退，写盘失败直接向用户报告。
        const part = await stream.next().catch(() => undefined)
        signal.throwIfAborted()
        if (!part || part.done) break
        if (received + part.value.length > asset.size) {
          received = 0
          break
        }
        await output.writeFile(part.value)
        received += part.value.length
        progress(received)
      }
    } finally {
      await output.close()
    }
  } finally {
    selected.close()
  }
  if (!received) await unlink(path)
  return received
}

/** 所有写入结束后，按文件顺序流式校验。校验通过前只保留临时文件。 */
export async function downloadUpdate(
  asset: UpdateAsset, downloads: string, signal: AbortSignal, onProgress: Progress, proxyFetch: ProxyFetch = fetch
): Promise<string> {
  signal.throwIfAborted()
  const source = new URL(asset.url)
  if (!source.href.startsWith(`${RELEASES_URL}/download/`) || source.search || source.hash) {
    throw new Error('下载地址不属于项目发布站点')
  }
  const dir = await mkdtemp(join(downloads, 'TVBox-'))
  const partial = join(dir, 'download.part')
  const file = join(dir, asset.name)
  async function verified(): Promise<boolean> {
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of createReadStream(partial, { signal, highWaterMark: MiB })) {
      hash.update(chunk)
      size += chunk.byteLength
    }
    signal.throwIfAborted()
    return size === asset.size && hash.digest('hex') === asset.sha256
  }
  try {
    const received = await transferProxy(asset, partial, signal, onProgress, proxyFetch)
    signal.throwIfAborted()
    if (received < asset.size) await transferOfficial(asset, partial, signal, onProgress, received)
    if (!await verified()) {
      if (!received) throw new Error('更新包校验失败，请重新下载')
      // 代理内容摘要不符时，丢弃所有代理字节，只从官方重新下载一次。
      await unlink(partial)
      await transferOfficial(asset, partial, signal, onProgress, 0)
      if (!await verified()) throw new Error('更新包校验失败，请重新下载')
    }
    signal.throwIfAborted()
    await rename(partial, file)
    return file
  } catch (err) {
    await unlink(partial).catch(() => {})
    await rmdir(dir).catch(() => {})
    throw err
  }
}

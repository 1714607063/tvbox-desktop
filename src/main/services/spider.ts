import { Worker } from 'node:worker_threads'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { Site } from '@shared/types'
import { parseCmsResponse } from './cms'
import { jsRequest } from './jsHttp'
import { getParsed, listSources } from './sources'

type Method = 'home' | 'homeVod' | 'category' | 'search' | 'detail' | 'play'
const queue: Array<() => void> = []
let active = 0

function authorized(site: Site): boolean {
  const current = getParsed(site.sourceId)?.sites.find((item) => item.key === site.key)
  return !!current && !current.unsupported && current.protocol === 'js' &&
    current.api === site.api && current.ext === site.ext
}

/** 本地配置只能导入自身目录下的 JS 模块。拒绝目录外的符号链接与 UNC 路径。 */
async function readModule(site: Site, href: string) {
  const source = (await listSources()).find((item) => item.id === site.sourceId)
  const url = new URL(href)
  if (!site.api.startsWith('file:///') || !source?.allowJs || source.kind !== 'file' ||
      url.host || !/\.m?js$/i.test(url.pathname)) throw new Error('禁止读取该本地模块')
  const config = /^file:/i.test(source.url) ? fileURLToPath(source.url) : source.url
  const root = await realpath(dirname(config))
  const file = await realpath(fileURLToPath(url))
  const path = relative(root, file)
  if (isAbsolute(path) || path.startsWith('..') || !/\.m?js$/i.test(path) || path.includes(':')) {
    throw new Error('本地 JS 模块必须在配置文件所在目录内')
  }
  const info = await stat(file)
  if (!info.isFile() || info.size > 2 * 1024 * 1024) throw new Error('本地模块无效或超过 2 MiB')
  return { code: 200, content: await readFile(file, 'utf8'), headers: {} }
}

/** 每次调用新建隔离实例。主进程只负责有上限的 HTTP 请求，不求值订阅中的脚本。 */
export async function runSpider(site: Site, method: Method, args: unknown[]): Promise<Record<string, unknown>> {
  if (site.unsupported || site.protocol !== 'js') throw new Error(site.unsupported ?? '非 JS 站点')
  if (active >= 3) await new Promise<void>((resolve) => queue.push(resolve))
  else active++
  try {
    if (!authorized(site)) throw new Error('JS 站点授权已关闭或配置已改变')
    const result = await execute(site, method, args)
    return parseCmsResponse(result)
  } finally {
    const next = queue.shift()
    if (next) next()
    else active--
  }
}

function execute(site: Site, method: Method, args: unknown[]): Promise<string> {
  const api = new URL(site.api).href
  const timeout = Math.max(1000, Math.min(30000, (site.timeout ?? 20) * 1000))
  const abort = new AbortController()
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const worker = new Worker(join(__dirname, 'spiderWorker.js'), {
    workerData: {
      api, key: site.key, ext: site.ext, method, args, gate, deadline: Date.now() + timeout
    },
    resourceLimits: { maxOldGenerationSizeMb: 96, stackSizeMb: 4 }
  })
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => finish('JS 站点执行超时'), timeout)
    function finish(error?: string, result?: string): void {
      if (abort.signal.aborted) return
      clearTimeout(timer)
      abort.abort()
      void worker.terminate()
      if (error || !result) reject(new Error(error || 'JS 站点未返回数据'))
      else resolve(result)
    }

    let requests = 0
    worker.once('error', (err) => finish(String(err)))
    worker.once('exit', () => finish('JS 站点执行中断'))
    worker.on('message', async (msg) => {
      if (!authorized(site)) return finish('JS 站点授权已关闭或配置已改变')
      if (msg.type === 'result') return finish(msg.error, msg.result)
      if (msg.type !== 'request' || ++requests > 24) return finish('JS 站点超出请求次数限制')
      try {
        const options = msg.url === api && msg.module ? { headers: site.header } : msg.options
        const response = msg.module && msg.url.startsWith('file:')
          ? await readModule(site, msg.url)
          : await jsRequest(api, msg.url, options, abort.signal)
        worker.postMessage({ response })
      } catch (err) {
        worker.postMessage({ error: (err as Error).message })
      }
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
    })
  })
}

import type { ReadableStreamDefaultReader } from 'node:stream/web'
import type { UpdateAsset } from '@shared/update'

const HOSTS = [
  'gh-proxy.com',
  'gh.acmsz.top',
  'gh.qfmc0721.cc.cd',
  'pull.525301.xyz',
  'github-proxy.memory-echoes.cn'
]
const SAMPLE_BYTES = 512 * 1024
const IDLE_MS = 6_000

export type ProxyFetch = (url: URL, options: RequestInit) => Promise<Response>

/** 一次普通 GET 同时用于测速和下载。未选中的响应只读取开头的一小段。 */
function candidate(host: string, asset: UpdateAsset, cancel: AbortSignal, request: ProxyFetch) {
  const stop = new AbortController()
  const signal = AbortSignal.any([cancel, stop.signal])
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const idle = setTimeout(() => stop.abort(), IDLE_MS)
  const abort = (): void => {
    clearTimeout(idle)
    void reader?.cancel().catch(() => {})
  }
  signal.addEventListener('abort', abort, { once: true })
  const close = (): void => stop.abort()

  const chunks: Uint8Array[] = []
  let size = 0
  let pending: Promise<Uint8Array | undefined> | undefined
  async function read(): Promise<Uint8Array | undefined> {
    signal.throwIfAborted()
    const part = await reader!.read()
    signal.throwIfAborted()
    if (part.done) return
    if (part.value.byteLength) idle.refresh()
    return part.value
  }

  async function sample(finished: () => boolean): Promise<void> {
    try {
      const res = await request(new URL(`https://${host}/${asset.url}`), {
        redirect: 'manual', credentials: 'omit', signal,
        headers: { 'Accept-Encoding': 'identity', 'User-Agent': 'TVBox-Desktop-Updater' }
      })
      const length = res.headers.get('content-length')
      if (signal.aborted || res.status !== 200 || !res.body ||
          (length !== null && Number(length) !== asset.size) ||
          /^(text\/|application\/(json|xhtml))/i.test(res.headers.get('content-type') ?? '')) {
        void res.body?.cancel().catch(() => {})
        throw new Error('代理未返回安装包')
      }
      reader = res.body.getReader()
      const signature = asset.kind === 'exe' ? [0x4d, 0x5a] : [0x50, 0x4b]
      while (size < Math.min(asset.size, SAMPLE_BYTES)) {
        pending = read()
        const chunk = await pending
        // 慢线路在测速截止时可能仍有一次读取未完成，由胜出线路接着消费。
        if (finished()) return
        pending = undefined
        if (!chunk || size + chunk.length > asset.size) throw new Error('代理响应长度异常')
        for (let i = 0; size + i < signature.length && i < chunk.length; i++) {
          if (chunk[i] !== signature[size + i]) throw new Error('代理返回的文件格式异常')
        }
        if (chunk.length) chunks.push(chunk)
        size += chunk.length
      }
    } catch (err) {
      close()
      throw err
    }
  }

  async function* stream(): AsyncGenerator<Uint8Array> {
    try {
      yield* chunks
      chunks.length = 0
      while (true) {
        const chunk = await (pending ?? read())
        pending = undefined
        if (!chunk) break
        yield chunk
      }
    } finally {
      close()
    }
  }
  return { host, sample, stream, close, get bytes() { return signal.aborted || size < 2 ? 0 : size } }
}

/** 同时起跑，先下载相同字节数的线路平均速度最高。慢网超过采样窗口则比较已收字节数。 */
export async function fastestProxy(asset: UpdateAsset, signal: AbortSignal, request: ProxyFetch) {
  signal.throwIfAborted()
  const probes = HOSTS.map(host => candidate(host, asset, signal, request))
  let finished = false
  let expire!: () => void
  const limit = new Promise<void>(resolve => { expire = resolve })
  const timer = setTimeout(expire, IDLE_MS)
  signal.addEventListener('abort', expire, { once: true })
  let winner: typeof probes[number] | undefined
  try {
    const first = Promise.any(probes.map(async probe => {
      await probe.sample(() => finished)
      return probe
    })).catch(() => undefined)
    const result = await Promise.race([first, limit])
    signal.throwIfAborted()
    winner = result || probes.filter(p => p.bytes).sort((a, b) => b.bytes - a.bytes)[0]
    return winner
  } finally {
    finished = true
    clearTimeout(timer)
    signal.removeEventListener('abort', expire)
    for (const probe of probes) if (probe !== winner) probe.close()
  }
}

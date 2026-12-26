import { readFile, stat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import JSON5 from 'json5'
import { decodeResponse, normalizeHeader, request } from './http'

type Config = Record<string, any>
const isObject = (value: unknown): value is Config =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function unwrapText(text: string): string {
  const body = text.trim()
  if (!body) throw new Error('订阅内容为空')
  const encoded = body.replace(/^data:application\/json(?:;charset=[\w-]+)?;base64,|^base64:\/\//i, '')
  return /^[a-zA-Z0-9+/_\s-]+={0,2}$/.test(encoded)
    ? Buffer.from(encoded, 'base64').toString('utf8').trim()
    : body
}

/** 只读取数据。JSON5 支持注释、尾逗号和单引号，不执行脚本。 */
export function parseSubscriptionText(text: string): unknown {
  return parseJson(unwrapText(text))
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    try {
      return JSON5.parse(body)
    } catch {
      throw new Error('订阅格式无法识别，请提供 JSON、带注释的 JSON 或普通 Base64 配置')
    }
  }
}

/** 独立的直播列表可以直接添加。文本仅保存订阅地址，播放时由直播模块刷新频道。 */
function parseDocument(text: string, base: URL): Config {
  const body = unwrapText(text)
  const playlist = /^\s*#(?:EXTM3U\b|EXTINF:)/im
  const channel = /^[^,，\r\n]+[,，]\s*(?:#(?:genre|类型)#?|(?:https?|rtmp|rtsp|rtp|udp|huya|douyin):\/\/)/im
  if (!body.startsWith('{') && !body.startsWith('[') && (playlist.test(body) || channel.test(body))) {
    return { lives: [{ name: '直播源', url: base.href }] }
  }
  const raw = parseJson(body)
  if (isObject(raw)) {
    if (!raw.lives && !raw.sites && (raw.channels || raw.groups || raw.channel)) return { lives: [raw] }
    const warehouses = raw.storeHouse ?? raw.storehouse
    if (Array.isArray(warehouses)) {
      raw.urls = [...(Array.isArray(raw.urls) ? raw.urls : []), ...warehouses]
      delete raw.storeHouse
      delete raw.storehouse
    }
    if (!['sites', 'urls', 'lives', 'parses', 'headers', 'flags', 'tvboxDesktop', 'home'].some((k) => k in raw)) {
      throw new Error('响应中未找到 TVBox 配置。请检查订阅地址和返回内容')
    }
    return raw
  }
  if (Array.isArray(raw)) {
    if (raw.some((item) => isObject(item) && item.sourceUrl)) return { urls: raw }
    if (raw.some((item) => isObject(item) && item.api)) return { sites: raw }
    const lives = raw.filter((item) => isObject(item) && (item.channels || item.channel || item.groups))
    const channels = raw.filter((item) =>
      isObject(item) && (item.name || item.title || item.tvgName) && (item.url || item.urls)
    )
    if (channels.length) lives.push({ name: '直播源', group: '其它', channels })
    if (lives.length) return { lives }
  }
  throw new Error('订阅应为包含 sites、lives 或 urls 等字段的对象或直播频道列表')
}

/** 相对资源以当前仓的最终地址为准。保留站点标识、裸域名、URL 模板和非路径 ext。 */
function resolveRef(value: unknown, base: URL, field: 'api' | 'ext' | 'url'): unknown {
  if (typeof value !== 'string') return value
  const ref = value.trim()
  if (!ref || /^(?:[a-z][\w+.-]*:|csp_|[{\[])/i.test(ref)) return value
  if (base.protocol === 'file:' && ref.startsWith('//')) return 'https:' + ref
  if (field !== 'url' && !/^(?:\.{1,2}\/|\/|\?)/.test(ref)) {
    const path = ref.split(/[;?#]/, 1)[0]
    const asset = /\.(?:js|mjs|json|jar|py|php|txt)$/i
    const firstPart = path.split('/', 1)[0]
    if (!asset.test(firstPart) && /^[\w.-]+\.[a-z]{2,}(?::\d+)?$/i.test(firstPart)) return value
    if (field === 'ext' && !asset.test(path)) return value
    if (!asset.test(firstPart) && !/^[\w-]+\//.test(path)) return value
  }
  try {
    const url = new URL(ref, base)
    // URL 构造器会转义路径中的大括号，后续模板替换需要原样拿到 {wd} 等占位符。
    return ref.includes('{') ? url.href.replace(/%7B(\w+)%7D/gi, '{$1}') : url.href
  } catch {
    return value
  }
}

function expandLive(entry: unknown, base: URL): unknown {
  const item = typeof entry === 'string' ? { name: '直播源', url: entry } : entry
  if (!isObject(item)) return entry
  const remote = base.protocol !== 'file:'
  // 本地多仓也可能包含远程订阅。保留来源，以便直播层在解开 proxy:// 后仍能阻止本地文件。
  if (remote) {
    item.remote = true
    item.baseUrl = base.href
  }
  const resolve = (value: unknown) =>
    remote && typeof value === 'string' && /^(?:file:|[a-z]:|\\\\)/i.test(value.trim())
      ? ''
      : resolveRef(value, base, 'url')
  for (const key of ['url', 'epg', 'logo']) if (key in item) item[key] = resolve(item[key])
  // 内嵌频道可能有 # 多线路、| 请求头等语法，交给直播层按 baseUrl 逐条解析。
  return item
}

/** 在各仓独立的上下文中展开，避免聚合后相对路径、Spider 和桌面版 type 编码串仓。 */
function expandConfig(raw: Config, base: URL): void {
  const desktop = /^tvbox-desktop\//i.test(raw.format)
  const header = normalizeHeader(raw.header)
  const timeout = raw.tvboxDesktop?.timeout ?? raw.settings?.timeout
  if (raw.spider) raw.spider = resolveRef(raw.spider, base, 'url')
  if (Array.isArray(raw.sites)) {
    for (const site of raw.sites) {
      if (!isObject(site)) continue
      // 标记由加载器决定，远程子仓即使处于本地多仓中也不能引用磁盘脚本。
      if (base.protocol === 'file:') site.localScript = true
      else delete site.localScript
      if (desktop) site.desktopFormat = true
      if (site.api) site.api = resolveRef(site.api, base, 'api')
      if (site.url) site.url = resolveRef(site.url, base, 'api')
      if (site.playUrl) site.playUrl = resolveRef(site.playUrl, base, 'url')
      if (site.jar || raw.spider) site.jar = resolveRef(site.jar || raw.spider, base, 'url')
      if (typeof site.ext === 'string') site.ext = resolveRef(site.ext, base, 'ext')
      if (isObject(site.ext) && site.ext.api) site.ext.api = resolveRef(site.ext.api, base, 'api')
      const rules = site.rules ?? site.ext?.rules
      if (isObject(rules)) {
        if (rules.search) rules.search = resolveRef(rules.search, base, 'api')
        if (rules.searchUrl) rules.searchUrl = resolveRef(rules.searchUrl, base, 'api')
      }
      if (timeout) site.timeout ??= timeout
      if (raw.header) site.header = { ...header, ...normalizeHeader(site.header ?? site.headers) }
    }
  }
  if (raw.lives) {
    const lives = Array.isArray(raw.lives) ? raw.lives : [raw.lives]
    raw.lives = lives.map((entry: unknown) => expandLive(entry, base))
  }
  if (Array.isArray(raw.parses)) {
    for (const parse of raw.parses) {
      if (isObject(parse) && parse.url) parse.url = resolveRef(parse.url, base, 'url')
    }
  }
  if (raw.settings?.headers) raw.headers ??= raw.settings.headers
}

const MAX_DEPTH = 4
const MAX_DOCUMENTS = 32
const MAX_BATCH = 4
const MAX_BYTES = 16 * 1024 * 1024

interface Document {
  url: URL
  depth: number
  config?: Config
  children: Document[]
}

async function readDocument(url: URL, timeoutMs: number): Promise<{ text: string; base: URL }> {
  if (url.protocol === 'file:') {
    if ((await stat(url)).size > MAX_BYTES) throw new Error('订阅文件超过大小限制')
    const text = await readFile(url, { encoding: 'utf8', signal: AbortSignal.timeout(timeoutMs) })
    return { text, base: url }
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('仅支持 HTTP(S) 订阅地址')
  const res = await request(url.href, { timeout: timeoutMs / 1000, maxBytes: MAX_BYTES })
  return { text: decodeResponse(res), base: new URL(res.finalUrl) }
}

/** 请求并发有上限。合并顺序固定为根仓在前、随后按声明顺序展开子树，站点去重留给 parseConfig。 */
export async function loadSubscription(
  url: string,
  kind: 'file' | 'url',
  timeout: number
): Promise<unknown> {
  const source = kind === 'file' && !/^file:/i.test(url) ? pathToFileURL(url) : new URL(url)
  if (kind === 'url' && !/^https?:$/.test(source.protocol)) throw new Error('仅支持 HTTP(S) 订阅地址')
  source.hash = ''
  const root: Document = { url: source, depth: 0, children: [] }
  const queue = [root]
  const seen = new Set([source.href])
  const ms = Math.min(120_000, Math.max(1, Math.round((timeout || 20) * 1000)))
  const deadline = Date.now() + ms * 2
  let remaining = MAX_BYTES
  let incomplete = false
  while (queue.length) {
    const budget = Math.min(ms, deadline - Date.now())
    if (budget <= 0 || remaining <= 0) {
      incomplete = true
      break
    }
    const batch = queue.splice(0, MAX_BATCH)
    const results = await Promise.allSettled(batch.map((doc) => readDocument(doc.url, budget)))
    for (const [index, result] of results.entries()) {
      const doc = batch[index]
      try {
        if (result.status === 'rejected') throw result.reason
        const { text, base } = result.value
        base.hash = ''
        seen.add(base.href)
        remaining -= Buffer.byteLength(text)
        if (remaining < 0) throw new Error('订阅内容超过大小限制')
        const raw = parseDocument(text, base)
        expandConfig(raw, base)
        doc.config = raw
        if (!Array.isArray(raw.urls)) continue
        for (const item of raw.urls) {
          if (doc.depth >= MAX_DEPTH || seen.size >= MAX_DOCUMENTS) {
            incomplete = true
            break
          }
          const ref = typeof item === 'string' ? item : item?.url ?? item?.sourceUrl
          const next = typeof ref === 'string' && ref.trim() ? URL.parse(ref.trim(), base) : null
          const local = next?.protocol === 'file:' && base.protocol === 'file:' && !next.host
          if (!next || (!local && !/^https?:$/.test(next.protocol))) {
            incomplete = true
            continue
          }
          next.hash = ''
          if (seen.has(next.href)) continue
          seen.add(next.href)
          const child: Document = { url: next, depth: doc.depth + 1, children: [] }
          doc.children.push(child)
          queue.push(child)
        }
      } catch (err) {
        if (doc === root) throw err
        incomplete = true
      }
    }
  }
  const raw = root.config
  if (!raw) throw new Error('订阅读取超时')
  if (!Array.isArray(raw.urls) || !raw.urls.length) return raw

  const flatten = (doc: Document): Config[] =>
    doc.config ? [doc.config, ...doc.children.flatMap(flatten)] : []
  const configs = flatten(root)
  const merged = { ...raw }
  // 这些字段已逐站展开，保留根仓的默认值会污染子仓。
  for (const key of ['format', 'spider', 'header', 'urls']) delete merged[key]
  for (const key of ['sites', 'lives', 'parses', 'headers', 'flags', 'rules', 'ads', 'doh', 'hosts']) {
    merged[key] = configs.flatMap((config) => (Array.isArray(config[key]) ? config[key] : []))
  }
  const sections = configs.flatMap((config) => {
    const value = (config.home ?? config.tvboxDesktop?.home)?.sections
    return Array.isArray(value) ? value : []
  })
  if (sections.length) merged.home = { ...(raw.home ?? raw.tvboxDesktop?.home), sections }
  if (!merged.sites.length && !merged.lives.length && !merged.parses.length) {
    throw new Error('多仓订阅未加载到任何站点、直播源或解析接口，请检查子仓地址和内容')
  }
  if (incomplete) {
    merged.notice = [raw.notice, '部分子仓加载失败或超过限制，已保留成功加载的内容'].filter(Boolean).join('\n')
  }
  return merged
}

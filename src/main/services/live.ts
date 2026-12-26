import { readFile } from 'node:fs/promises'
import type { LiveGroupEntry, LiveResult, LiveSource, LiveSourceStat, ParsedConfig } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { getSettings } from './settings'
import { decodeResponse, matchHeaderRules, request } from './http'
import { liveHeaders, normalizeLives, splitLiveUrls, streamAddress } from './liveConfig'
import { getParsed, listSources } from './sources'
import { parseSubscriptionText } from './subscription'

/**
 * 电视直播源的解析。
 *
 * 配置可以内嵌频道，也可以引用外部列表：
 *   · JSON —— TVBox 的 groups[].channel、group/channels、lives 和旧版 redirect
 *   · m3u —— 标准的 #EXTM3U / #EXTINF:-1 tvg-name="..." group-title="...",显示名
 *   · txt —— 国内常见的「分组名,#genre#」开头，随后每行「频道名,地址」
 * type 字段只能当提示，实际以内容判断（配置写错了也能用）。
 */

interface RawChannel {
  name: string
  url: string
  group: string
  logo?: string
  header?: Record<string, string>
}

/** 播放参数行作用于后面的一个频道，避免把来源头串到下一个站点。 */
function parseHeaderLine(line: string): Record<string, string> | undefined {
  const match = /^(?:#EXTVLCOPT:http-)?(ua|user-agent|referrer|referer|origin)=(.*)$/i.exec(line)
  if (match) return liveHeaders({ [match[1]]: match[2] })
  const json = /^(?:header=|#EXTHTTP:)(.*)$/i.exec(line)
  if (json) return liveHeaders({ header: json[1] })
  const kodi = /^#KODIPROP:inputstream\.adaptive\.(?:stream|common)_headers=(.*)$/i.exec(line)
  if (kodi) return liveHeaders(Object.fromEntries(new URLSearchParams(kodi[1])))
}

function toChannels(
  meta: Omit<RawChannel, 'url'>, raw: string, baseUrl?: string
): RawChannel[] {
  const out: RawChannel[] = []
  for (const part of splitLiveUrls(raw)) {
    const line = streamAddress(part, baseUrl)
    if (!line) continue
    const { header, ...channel } = meta
    const merged = { ...header, ...line.header }
    out.push({ ...channel, url: line.url, ...(Object.keys(merged).length ? { header: merged } : {}) })
  }
  return out
}

/**
 * 分组名归一。
 *
 * 公开源里的分组名带装修符，同一类内容在不同源里写法不一样：
 * 「•游戏「赛事」」去掉符号后是「游戏赛事」，跟本地内置的「游戏赛事」要落到同一组，
 * 否则用户会看到两个意思一样的分组。
 */
function stripDecorator(raw: string): string {
  return raw
    .replace(/^[\s•·・*\-—]+/, '')
    .replace(/[「」【】《》[\]（）()]/g, '')
    .trim()
}

const GROUP_ALIAS: Array<{ re: RegExp; name: string }> = [
  { re: /^游戏/, name: '游戏赛事' },
  { re: /^影视/, name: '影视轮播' },
  { re: /^咪咕/, name: '咪咕移动' }
]

function normalizeGroup(raw: string): string {
  const name = stripDecorator(raw)
  if (!name) return '其它'
  if (/^(未分组|其他|其它|默认|default|undefined|null)$/i.test(name)) return '其它'
  for (const alias of GROUP_ALIAS) if (alias.re.test(name)) return alias.name
  return name
}

export function parseM3u(text: string, baseUrl?: string): RawChannel[] {
  const out: RawChannel[] = []
  let pending: { name: string; group: string; logo?: string } | null = null
  let header: Record<string, string> = {}

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    if (/^#EXTINF:/i.test(line)) {
      // 属性段在冒号之后、第一个逗号之前；逗号之后的才是显示名
      const body = line.slice(line.indexOf(':') + 1)
      // 属性值里也可能有逗号（如带尺寸的台标 URL）。
      const comma = body.replace(/"[^"]*"|'[^']*'/g, (s) => ' '.repeat(s.length)).indexOf(',')
      const attrs = comma >= 0 ? body.slice(0, comma) : body
      const label = comma >= 0 ? body.slice(comma + 1).trim() : ''
      const pick = (key: string): string => {
        const m = attrs.match(new RegExp(`(?:^|\\s)${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s]+))`, 'i'))
        return (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim()
      }
      const name = pick('tvg-name') || label
      const logo = pick('tvg-logo')
      const image = logo && URL.parse(logo, baseUrl)
      pending = {
        name,
        group: pick('group-title'),
        logo: image && isHttpUrl(image.href) ? image.href : undefined
      }
      Object.assign(header, liveHeaders({ ua: pick('http-user-agent'), referer: pick('http-referrer') }))
      continue
    }

    const params = parseHeaderLine(line)
    if (params) {
      Object.assign(header, params)
      continue
    }
    if (pending && /^#EXTGRP:/i.test(line)) pending.group = line.slice(8).trim()
    if (line.startsWith('#')) continue

    if (pending) {
      out.push(...toChannels({
        name: pending.name || line,
        group: normalizeGroup(pending.group),
        logo: pending.logo,
        header
      }, line, baseUrl))
      pending = null
      header = {}
    }
  }
  return out.filter((c) => c.url && c.name)
}

export function parseTxt(text: string, baseUrl?: string): RawChannel[] {
  const out: RawChannel[] = []
  let group = '其它'
  let header: Record<string, string> = {}

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('//')) continue

    // 「央视频道,#genre#」——#genre# 也可能写成 #genre 或 #类型#
    if (/[,，]\s*#(?:genre|类型)#?/i.test(line)) {
      group = normalizeGroup(line.split(/[,，]/)[0])
      header = {}
      continue
    }
    const params = parseHeaderLine(line)
    if (params) {
      Object.assign(header, params)
      continue
    }
    if (line.startsWith('#')) continue

    const idx = line.search(/[,，]/)
    if (idx <= 0) continue
    const name = line.slice(0, idx).trim()
    const url = line.slice(idx + 1).trim()
    if (name && url) out.push(...toChannels({ name, group, header }, url, baseUrl))
    header = {}
  }
  return out
}

function inlineChannels(source: LiveSource): RawChannel[] {
  const defaults = liveHeaders({ header: source.header })
  return (source.channels ?? []).flatMap(({ name, urls, group, logo, header }) =>
    urls.map((url) => ({
      name, url, group: normalizeGroup(group), logo, header: { ...defaults, ...header }
    }))
  )
}

function parsePlaylist(text: string, baseUrl?: string): { channels: RawChannel[]; links: LiveSource[] } {
  const body = text.trim()
  if (/^(?:base64:\/\/)?[\w+/=\s-]+$/.test(body)) {
    const decoded = Buffer.from(body.replace(/^base64:\/\//i, ''), 'base64').toString('utf8')
    if (/^\s*[[{]|#EXTM3U|#genre#|,https?:\/\//i.test(decoded)) text = decoded
  }
  if (/^\s*(?:[[{]|\/\*|\/\/)/.test(text) && !/#genre#|#EXTM3U/i.test(text)) {
    const data = parseSubscriptionText(text) as { lives?: unknown }
    // 有些 JSON 列表省略分组，直接给出 [{name,url}, ...]。
    const flat = Array.isArray(data) && data.every((ch) => ch?.url || ch?.urls)
    const list = normalizeLives(flat ? { group: '其它', channels: data } : data?.lives ?? data, { baseUrl })
    return { channels: list.flatMap(inlineChannels), links: list.filter((l) => l.url) }
  }
  const m3u = /^\s*#EXT(?:M3U|INF)/im.test(text) && !/#genre#/i.test(text)
  return { channels: m3u ? parseM3u(text, baseUrl) : parseTxt(text, baseUrl), links: [] }
}

export function parseLiveContent(text: string, baseUrl?: string): RawChannel[] {
  return parsePlaylist(text, baseUrl).channels
}

/** 外部 JSON 可能引用另一份列表，只允许有限层 HTTP(S) 引用并用 URL 去环。 */
async function readSource(source: LiveSource, timeout: number, config: ParsedConfig[]): Promise<RawChannel[]> {
  const seen = new Set<string>()
  const rules = config.flatMap((p) => p.headers)
  const channels = inlineChannels(source)
  const queue = [{ live: source, depth: 0 }]
  const deadline = Date.now() + timeout * 2_000
  let remaining = 16 * 1024 * 1024
  let error: unknown
  while (queue.length && seen.size < 24) {
    const { live, depth } = queue.shift()!
    if (!live.url || seen.has(live.url)) continue
    seen.add(live.url)
    try {
      let text: string
      let baseUrl: string | undefined
      if (isHttpUrl(live.url)) {
        const budget = Math.min(timeout, (deadline - Date.now()) / 1000)
        if (budget <= 0 || remaining <= 0) {
          error = new Error('直播源加载超时或内容过大')
          break
        }
        const header = { ...matchHeaderRules(live.url, rules), ...live.header }
        const res = await request(live.url, { timeout: budget, header, maxBytes: remaining })
        remaining -= res.buffer.length
        baseUrl = res.finalUrl
        text = decodeResponse(res)
      } else if (!depth) {
        // normalizeLives 仅为用户显式导入的本地订阅保留本地列表路径。
        text = await readFile(live.url, 'utf8')
      } else continue
      const defaults = liveHeaders({ header: live.header })
      if (baseUrl && /^#EXT-X-(?:TARGETDURATION|STREAM-INF|MEDIA-SEQUENCE):/im.test(text)) {
        // 实际返回的是 HLS 媒体或主播放清单，不能把其中的分片当作频道。
        channels.push({ name: live.name, group: '其它', url: live.url, header: defaults })
        continue
      }
      const parsed = parsePlaylist(text, baseUrl)
      for (const ch of parsed.channels) channels.push({ ...ch, header: { ...defaults, ...ch.header } })
      if (depth < 2) {
        for (const child of parsed.links.slice(0, 24)) queue.push({ live: child, depth: depth + 1 })
      }
    } catch (err) {
      error = err
    }
  }
  if (error && !channels.length) throw error
  return channels
}

/** 合并同一频道的多条线路：同名频道收成一张卡，卡上列出来自哪些源 */
function mergeChannels(raw: Array<RawChannel & { source: string }>): LiveGroupEntry[] {
  const byName = new Map<string, LiveGroupEntry['channels'][number]>()

  for (const ch of raw) {
    const key = ch.name
    const hit = byName.get(key)
    if (hit) {
      if (!hit.urls.some((u) => u.url === ch.url)) hit.urls.push({ url: ch.url, source: ch.source })
      if (!hit.logo && ch.logo) hit.logo = ch.logo
      continue
    }
    byName.set(key, {
      name: ch.name,
      group: ch.group,
      logo: ch.logo,
      urls: [{ url: ch.url, source: ch.source }]
    })
  }

  const groups = new Map<string, LiveGroupEntry>()
  for (const ch of byName.values()) {
    let g = groups.get(ch.group)
    if (!g) {
      g = { name: ch.group, channels: [] }
      groups.set(ch.group, g)
    }
    g.channels.push(ch)
  }
  for (const g of groups.values()) g.channels.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))

  // 「其它」永远排最后，其余按频道数从多到少
  return [...groups.values()].sort((a, b) => {
    if (a.name === '其它') return 1
    if (b.name === '其它') return -1
    return b.channels.length - a.channels.length || a.name.localeCompare(b.name, 'zh-CN')
  })
}

/** 从所有启用配置源里收集 lives，并去重 */
export function collectLiveSources(parsed: ParsedConfig[]): LiveSource[] {
  const seen = new Set<string>()
  const out: LiveSource[] = []
  for (const config of parsed) {
    for (const live of config.lives) {
      const url = (live.url ?? '').trim()
      if (url ? seen.has(url) : !live.channels?.length) continue
      if (url) seen.add(url)
      out.push({ ...live, name: live.name || url, url })
    }
  }
  return out
}

/**
 * 内置的自定义频道。
 *
 * 这些不是任何 IPTV 订阅能提供的东西 —— 它们是某个主播的房间，地址要现解析
 * （见 streamResolve.ts）。写死在代码里，跟着应用走：换订阅、跑自检清空配置源都不会把它们弄丢。
 *
 * 分组名「游戏赛事」会被 normalizeGroup 的别名规则并到公开源的「•游戏「赛事」」里。
 */
export const BUILTIN_LIVE = `游戏赛事,#genre#
danking直播,huya://10188
`

/** 内置频道始终算一个直播源 */
const BUILTIN_SOURCE = { name: '内置自定义频道', url: 'builtin://custom' }

let cache: { at: number; result: LiveResult } | null = null
const streamHeaders = new Map<string, Record<string, string>>()

function requestKey(url: string): string {
  try {
    const key = new URL(url)
    key.hash = ''
    return key.href
  } catch { return url }
}

/** 只匹配订阅声明的播放 URL，不给同域名下的其它请求添加直播参数。 */
export function liveHeadersFor(url: string): Record<string, string> {
  if (!streamHeaders.size || !isHttpUrl(url)) return {}
  return streamHeaders.get(requestKey(url)) ?? {}
}

const TTL = 10 * 60 * 1000
/** 换一次配置源就 +1，用来认出「还在飞的那次加载」属于上一套源 */
let generation = 0

export function clearLiveCache(): void {
  cache = null
  streamHeaders.clear()
  // 光清 cache 不够：很可能正好有一次 loadLive 还在飞，它跑完会把**上一个源**
  // 的结果写回 cache。表现成「同步完新订阅再进电视直播，看到的还是旧分组」，
  // 而且只在换源和首次加载撞上时才复现（自检第一次跑必挂就是这么来的）。
  generation++
}

export async function loadLive(force = false): Promise<LiveResult> {
  if (!force && cache && Date.now() - cache.at < TTL) return cache.result

  const gen = generation

  const list = await listSources()
  const parsed = list
    .filter((s) => s.enabled)
    .map((s) => getParsed(s.id))
    .filter((p): p is ParsedConfig => Boolean(p))
  const sources = collectLiveSources(parsed)

  const settings = await getSettings()
  const stats: LiveSourceStat[] = []
  const all: Array<RawChannel & { source: string }> = []

  // 内置频道先塞进去，这样即使一个配置源都没有，电视直播页也不是空的
  const builtin = parseLiveContent(BUILTIN_LIVE)
  for (const ch of builtin) all.push({ ...ch, source: BUILTIN_SOURCE.name })
  stats.push({ ...BUILTIN_SOURCE, channels: builtin.length })

  // 多仓订阅可能有大量外链。限制同时发出的请求数，按配置顺序合并，优先采用前者。
  const loaded: RawChannel[][] = new Array(sources.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < sources.length) {
      const index = next++
      const source = sources[index]
      const stat: LiveSourceStat = { name: source.name, url: source.url, channels: 0 }
      try {
        loaded[index] = await readSource(source, settings.timeout, parsed)
        stat.channels = loaded[index].length
        if (!stat.channels) stat.error = '没有解析出任何频道，格式可能不兼容'
      } catch (err) {
        stat.error = (err as Error).message
      }
      stats[index + 1] = stat
    }
  }
  await Promise.all(Array.from({ length: Math.min(sources.length, 8) }, worker))
  loaded.forEach((channels, index) => {
    for (const ch of channels) all.push({ ...ch, source: sources[index].name })
  })

  const groups = mergeChannels(all)
  const result: LiveResult = { groups, total: all.length, sources: stats }
  // 期间换过配置源就说明这份结果已经过期了，别写回缓存 —— 照旧把本次结果
  // 返回给调用方（它要的就是当下这一次），但不让它污染下一次。
  if (gen === generation) {
    cache = { at: Date.now(), result }
    streamHeaders.clear()
    for (const ch of all) {
      if (!ch.header || !Object.keys(ch.header).length || !isHttpUrl(ch.url)) continue
      const key = requestKey(ch.url)
      if (!streamHeaders.has(key)) streamHeaders.set(key, ch.header)
    }
  }
  return result
}

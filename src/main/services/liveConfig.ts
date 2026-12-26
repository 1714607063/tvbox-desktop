import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { LiveSource } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import { normalizeHeader } from './http'

type Row = Record<string, unknown>
type Headers = Record<string, string>
type Options = { allowLocal?: boolean; baseUrl?: string }

const row = (value: unknown): Row =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {}
const str = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : value ? [value] : []

const HEADER_NAMES: Record<string, string> = {
  ua: 'User-Agent', 'user-agent': 'User-Agent', useragent: 'User-Agent',
  referer: 'Referer', referrer: 'Referer', origin: 'Origin'
}

/** 频道请求头会作用于 Electron 会话，只允许这三种媒体播放参数。 */
export function liveHeaders(input: unknown, forPlaylist = false): Headers {
  const obj = row(input)
  const result: Headers = {}
  const put = (key: string, value: unknown): void => {
    const k = key.toLowerCase()
    const text = str(value)
    if (!text || /[\r\n\0]/.test(text)) return
    if (Object.hasOwn(HEADER_NAMES, k)) result[HEADER_NAMES[k]] = text
    else if (forPlaylist && /^(?:x-[a-z0-9_-]+|authorization|cookie|accept|accept-language)$/.test(k)) {
      result[key] = text
    }
  }
  const headers = normalizeHeader(obj.header ?? obj.headers)
  for (const [k, v] of Object.entries(headers)) put(k, v)
  for (const [k, v] of Object.entries(obj)) {
    if (Object.hasOwn(HEADER_NAMES, k.toLowerCase())) put(k, v)
  }
  return result
}

/** 老版 redirect 组实际是一个外链列表。这里只还原公开 URL，不调用 proxy/Spider。 */
function unwrapProxy(value: string): string {
  const params = new URLSearchParams(value.slice('proxy://'.length).replace(/^\?/, '').replace(/\+/g, '%2B'))
  if (params.get('do')?.toLowerCase() !== 'live') return ''
  let ext = (params.get('ext') ?? '').trim()
  if (/^[\w+/=-]+$/.test(ext)) ext = Buffer.from(ext, 'base64').toString('utf8').trim()
  return isHttpUrl(ext) ? ext : ''
}

function resolveAddress(raw: string, baseUrl?: string): string {
  if (!raw) return ''
  if (/^proxy:\/\//i.test(raw)) return unwrapProxy(raw)
  if (baseUrl && isHttpUrl(baseUrl) && !/^[\w+.-]+:|^\\/.test(raw)) {
    try { return new URL(raw, baseUrl).href } catch { return '' }
  }
  return raw
}

function playlistUrl(raw: string, allowLocal: boolean, baseUrl?: string): string {
  const url = resolveAddress(raw, baseUrl)
  if (isHttpUrl(url)) return url
  if (!allowLocal || !url) return ''
  try {
    const path = /^file:/i.test(url) ? fileURLToPath(url) : url
    return isAbsolute(path) && !/^[\\/]{2}/.test(path) ? path : ''
  } catch { return '' }
}

/** 允许 URL 自身带 #fragment，只在下一段确实是地址时分隔。 */
export function splitLiveUrls(input: string): string[] {
  return input.split(/#(?=\s*[a-z]+:\/\/)/i).map((part) => part.trim()).filter(Boolean)
}

export function streamAddress(input: string, baseUrl?: string): { url: string; header: Headers } | undefined {
  const [raw, metadata] = input.split('|', 2)
  // TVBox 支持 $线路名。保留查询参数内的 $，避免破坏带签名的播放地址。
  const value = raw.includes('?') ? raw.trim() : raw.trim().replace(/\$[^$/?:&#=]+$/, '')
  if (!value || /^proxy:/i.test(value) || /[\r\n\0<>]/.test(value)) return
  const url = resolveAddress(value, baseUrl)
  if (!/^(https?|rtmp|rtsp|rtp|udp|huya|douyin):\/\//i.test(url)) return
  return { url, header: metadata ? liveHeaders(Object.fromEntries(new URLSearchParams(metadata))) : {} }
}

/** 同时处理 lives、旧式 group/channels、groups[].channel 和外链直播 JSON。 */
export function normalizeLives(raw: unknown, options: Options = {}): LiveSource[] {
  const out: LiveSource[] = []
  const seen = new Set<string>()
  for (const item of array(raw)) {
    const obj: Row = typeof item === 'string' ? { url: item } : row(item)
    const name = str(obj.name) || str(obj.group) || '直播源'
    const allowLocal = options.allowLocal === true && !obj.remote
    const baseUrl = options.baseUrl ?? (obj.remote ? str(obj.baseUrl) : undefined)
    const header = liveHeaders(obj, true)
    const defaults = {
      name, type: typeof obj.type === 'string' || typeof obj.type === 'number' ? obj.type : 0,
      ...(str(obj.epg) ? { epg: str(obj.epg) } : {}),
      ...(Object.keys(header).length ? { header } : {})
    }
    const addPlaylist = (input: string, label = name): void => {
      if (!input) return
      const url = playlistUrl(input, allowLocal, baseUrl)
      if (!url || seen.has(url)) return
      seen.add(url)
      out.push({ ...defaults, name: label, url })
    }
    addPlaylist(str(obj.url))
    const channels: NonNullable<LiveSource['channels']> = []
    const groups = [obj, ...array(obj.groups).map(row)]
    for (const group of groups) {
      const label = str(group.group) || str(group.name) || name
      const entries = group.channels ?? group.channel ?? (group.urls ? [group] : [])
      const inherited = liveHeaders(group)
      for (const entry of array(entries)) {
        const ch = row(entry)
        const title = str(ch.name) || str(ch.title) || str(ch.tvgName)
        const logo = resolveAddress(str(ch.logo), baseUrl)
        const meta = {
          name: title, group: str(ch.group) || label, ...(isHttpUrl(logo) ? { logo } : {})
        }
        const seenUrls = new Set<string>()
        const chHeader = { ...inherited, ...liveHeaders(ch) }
        let current: (typeof channels)[number] | undefined
        for (const candidate of array(ch.urls ?? ch.url)) {
          for (const input of splitLiveUrls(str(candidate) || str(row(candidate).url))) {
            if (/^proxy:/i.test(input) || /^redirect$/i.test(label)) {
              addPlaylist(input, title || name)
            } else if (title) {
              const line = streamAddress(input, baseUrl)
              if (!line || seenUrls.has(line.url)) continue
              seenUrls.add(line.url)
              if (Object.keys(line.header).length) {
                channels.push({ ...meta, urls: [line.url], header: { ...chHeader, ...line.header } })
                current = undefined
              } else {
                if (!current) {
                  current = { ...meta, urls: [] }
                  if (Object.keys(chHeader).length) current.header = chHeader
                  channels.push(current)
                }
                current.urls.push(line.url)
              }
            }
          }
        }
      }
    }
    if (channels.length) out.push({ ...defaults, url: '', channels })
  }
  return out
}

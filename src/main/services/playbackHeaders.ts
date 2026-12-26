import type { ParseResult } from '@shared/types'
import { normalizeHeader } from './http'

/** 按播放器窗口和媒体来源限定请求头。分片仅继承非凭据类媒体参数。 */
interface Playback {
  href: string
  origin: string
  at: number
  exact: Record<string, string>
  segments: Record<string, string>
}

const active = new Map<number, Playback>()

export function registerPlayback(id: number, result: ParseResult): void {
  active.delete(id)
  if (!result.ok || !result.header) return
  const url = URL.parse(result.url)
  if (!url || !/^https?:$/.test(url.protocol)) return
  url.hash = ''
  const exact: Record<string, string> = {}
  const segments: Record<string, string> = {}
  for (const [name, value] of Object.entries(normalizeHeader(result.header))) {
    if (/^(user-agent|referer|origin)$/i.test(name)) segments[name] = value
    else if (!/^(cookie|authorization|x-[\w-]+)$/i.test(name)) continue
    exact[name] = value
  }
  if (Object.keys(exact).length) {
    active.set(id, { href: url.href, origin: url.origin, at: Date.now(), exact, segments })
  }
}

export function playbackHeadersFor(id: number | undefined, href: string): Record<string, string> {
  if (id === undefined) return {}
  const rule = active.get(id)
  if (!rule || Date.now() - rule.at > 4 * 60 * 60 * 1000) return {}
  const url = URL.parse(href)
  if (!url || url.origin !== rule.origin) return {}
  url.hash = ''
  if (url.href === rule.href) return rule.exact
  return /\.(ts|m4s|m3u8|aac|mp4|key)$/i.test(url.pathname) ? rule.segments : {}
}

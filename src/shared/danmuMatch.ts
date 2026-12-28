import type { DanmuCandidate, DanmuItem, DanmuQuery } from './danmu'

function compact(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s·•:：《》【】()_\-]/g, '')
}

function name(title: string): string {
  // 保留季、部和番外等区分作品的标识。
  return compact(title).replace(/(?:国语版|普通话版|高清版|超清版|完整版|1080p|2160p|4k)$/i, '')
}

export function danmuEpisodeKey(text: string, preferDate = false): string {
  const value = text.normalize('NFKC').trim()
  if (/^(正片|电影|剧场版|蓝光|高清|超清|完整版|(?:BD|HD|4K|1080P|720P)(?:中字|国语|高清)?)$/i.test(value)) return 'movie'
  if (/预告|花絮|加更|特别篇|番外|精华|纯享/.test(value)) return compact(value)
  const date = value.match(/(20\d\d)[-./年]?(\d{2})[-./月]?(\d{2})/)
  const split = value.match(/[上下中](?=[）)集期\s]|$)/)?.[0] ?? ''
  const n = /^(?:第|ep?)?\s*(\d+)\s*(?:集|话|期)?(?=$|[\s:：.、_-]|[上中下])/i.exec(value)
  // 同日更新的多集用集号区分。按日期查询的节目仍可匹配附带日期的分集标题。
  if (date && (preferDate || !n || date.index === value.indexOf(n[1]))) return date.slice(1).join('') + split
  return n ? '#' + Number(n[1]) + split : compact(value)
}

/** 各平台可能用「第01集」「第1集」「EP1」表示同一集。没有集号时不返回整部剧。 */
export function filterDanmuEpisode<T extends Pick<DanmuQuery, 'episode'>>(current: string, rows: T[]): T[] {
  const key = danmuEpisodeKey(current)
  if (!key) return []
  const byDate = /^20\d{6}[上中下]?$/.test(key)
  return rows.filter(row => danmuEpisodeKey(row.episode, byDate) === key)
}

function year(value?: string): string {
  return value?.match(/(?:19|20)\d{2}/)?.[0] ?? ''
}

export function rankDanmu(query: DanmuQuery, raw: DanmuCandidate[]) {
  const title = name(query.title)
  const date = year(query.year)
  const seen = new Set<string>()
  const rows = []
  for (const candidate of filterDanmuEpisode(query.episode, raw)) {
    const exactTitle = name(candidate.title) === title
    const release = year(candidate.year)
    const wrongYear = !!date && !!release && release !== date
    const score = Number(exactTitle) * 8 +
      (wrongYear ? -6 : date && release ? 3 : 0) - (candidate.platform === 'dandan' ? 1 : 0)
    rows.push({ candidate, score, release, exactTitle })
  }
  const ranked = rows.sort((a, b) => b.score - a.score).filter(({ candidate }) => {
    const key = candidate.platform + ':' + candidate.url + (candidate.platform === 'bilibili' ? ':' + danmuEpisodeKey(candidate.episode) : '')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const matches = ranked.filter(row => row.exactTitle)
  // 同名多年份、同站多个版本，均交给用户选择，避免自动加载错集。
  const years = new Set(matches.map(row => row.release).filter(Boolean))
  const eligible = matches.filter(row => !date || !years.size || row.release === date)
  const unique = new Set<string>()
  const ambiguous = (!date && years.size > 1) || eligible.some(({ candidate }) => {
    if (unique.has(candidate.platform)) return true
    unique.add(candidate.platform)
    return false
  })
  return {
    sorted: ranked.map(row => row.candidate),
    auto: ambiguous ? [] : eligible.map(row => row.candidate)
  }
}

/** 在同一时间附近重复出现的同文弹幕只保留一条。超量时均匀抽样，覆盖片尾。 */
export function mergeDanmu(groups: DanmuItem[][], limit = 50_000): DanmuItem[] {
  if (groups.length === 0) return []
  // 同一时刻的重复内容优先保留原平台的配色，不移动任何弹幕的播放时间。
  const style = (row: DanmuItem) => row.endColor ? 2 : Number(row.color !== '#ffffff')
  const sorted = groups.flat().sort((a, b) => a.time - b.time || style(b) - style(a))
  const last = new Map<string, number>()
  const result = sorted.filter(item => {
    const key = item.text.trim().replace(/\s+/g, ' ')
    if (item.time - (last.get(key) ?? -Infinity) <= 1) return false
    last.set(key, item.time)
    return true
  })
  if (result.length <= limit) return result
  return Array.from({ length: limit }, (_, i) => result[Math.floor(i * (result.length - 1) / (limit - 1))])
}

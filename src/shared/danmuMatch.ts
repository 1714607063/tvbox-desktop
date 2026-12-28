import type { DanmuCandidate, DanmuItem, DanmuQuery } from './danmu'

function compact(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s·•:：《》【】()_\-]/g, '')
}

function name(title: string): string {
  // 保留季、部和番外等区分作品的标识。
  return compact(title).replace(/(?:国语版|普通话版|高清版|超清版|完整版|1080p|2160p|4k)$/i, '')
}

function part(text: string): string {
  const value = text.normalize('NFKC').trim()
  if (/^(正片|电影|剧场版|蓝光|高清|超清|完整版|(?:BD|HD|4K|1080P|720P)(?:中字|国语|高清)?)$/i.test(value)) return 'movie'
  if (/预告|花絮|加更|特别篇|番外|精华|纯享/.test(value)) return compact(value)
  const date = value.match(/(20\d\d)[-./年]?(\d{2})[-./月]?(\d{2})/)
  const split = value.match(/[上下中](?=[）)集期\s]|$)/)?.[0] ?? ''
  if (date) return date.slice(1).join('') + split
  const n = /^(?:第|ep?)?\s*(\d+)\s*(?:集|话|期)?(?=$|[\s:：.、_-]|[上中下])/i.exec(value)
  return n ? '#' + Number(n[1]) + split : compact(value)
}

function year(value?: string): string {
  return value?.match(/(?:19|20)\d{2}/)?.[0] ?? ''
}

export function rankDanmu(query: DanmuQuery, raw: DanmuCandidate[]) {
  const title = name(query.title)
  const episode = part(query.episode)
  const date = year(query.year)
  const seen = new Set<string>()
  const rows = []
  for (const candidate of raw) {
    const exactTitle = name(candidate.title) === title
    const label = episode.startsWith('#')
      ? candidate.episode.replace(/\s+20\d{2}-\d{2}-\d{2}$/, '') : candidate.episode
    const exactPart = episode !== '' && part(label) === episode
    const release = year(candidate.year)
    const wrongYear = !!date && !!release && release !== date
    const score = Number(exactTitle) * 8 + Number(exactPart) * 12 +
      (wrongYear ? -6 : date && release ? 3 : 0) - (candidate.platform === 'dandan' ? 1 : 0)
    rows.push({ candidate, score, release, exactTitle, exactPart })
  }
  const ranked = rows.sort((a, b) => b.score - a.score).filter(({ candidate }) => {
    const key = candidate.platform + ':' + candidate.url + (candidate.platform === 'bilibili' ? ':' + part(candidate.episode) : '')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const matches = ranked.filter(row => row.exactTitle && row.exactPart)
  // 同名多年份、同站多个版本，均交给用户选择，避免自动加载错集。
  const years = new Set(matches.map(row => row.release).filter(Boolean))
  const eligible = matches.filter(row => !date || !years.size || row.release === date)
  const unique = new Set<string>()
  const ambiguous = (!date && years.size > 1) || eligible.some(({ candidate }) => {
    if (unique.has(candidate.platform)) return true
    unique.add(candidate.platform)
    return false
  })
  // 有集号只显示相符的集，留空时允许手动浏览整部剧。
  return {
    sorted: ranked.filter(row => !episode || row.exactPart).map(row => row.candidate),
    auto: ambiguous ? [] : eligible.map(row => row.candidate)
  }
}

/** 在同一时间附近重复出现的同文弹幕只保留一条。超量时均匀抽样，覆盖片尾。 */
export function mergeDanmu(groups: DanmuItem[][], limit = 50_000): DanmuItem[] {
  if (groups.length === 0) return []
  const sorted = groups.flat().sort((a, b) => a.time - b.time)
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

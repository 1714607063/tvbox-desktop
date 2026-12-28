import { useEffect, useMemo, useState } from 'react'
import type { SiteSearchResult, Vod, VodDetail } from '@shared/types'
import { useApp } from '@/store/useApp'
import { isCommentary, normalizeName, scoreCandidate } from './normalize'

// 仅处理播放页片名末尾的版本和字幕标签，不截断副标题、季号或部数。
const EDITION = /[\s._\-【[(（]*(?:加长版|导演剪辑版|未删减版|修复版|中英(?:双语)?字幕|中文字幕|简繁字幕|中英双字|中字|双语字幕|国语版?|粤语版?|普通话版?|高清版?|超清|蓝光|HD|BD|4K|1080P|2160P)[】\])）\s]*$/i

function sourceTitle(title: string): string {
  let value = title.trim()
  for (;;) {
    const shorter = value.replace(EDITION, '').trim()
    if (!shorter || shorter === value) return value
    value = shorter
  }
}

function titleKey(title: string): string {
  return normalizeName(sourceTitle(title).replace(/[()（）]/g, ''))
}

function bestAlternative(result: SiteSearchResult, title: string, year: string, filter: boolean): Vod | undefined {
  const target = titleKey(title)
  const edition = normalizeName(title)
  let best: Vod | undefined
  let highest = -1
  for (const vod of result.list) {
    if (vod.siteKey !== result.siteKey || !vod.vod_id || !target || titleKey(vod.vod_name) !== target) continue
    if (filter && isCommentary(vod.vod_name, vod.type_name)) continue
    const release = String(vod.vod_year ?? '').match(/(?:19|20)\d{2}/)?.[0]
    if (year && release && year !== release) continue
    const score = (year && release ? 20 : 0) + (normalizeName(vod.vod_name) === edition ? 10 : 0) + scoreCandidate(vod)
    if (score > highest) {
      highest = score
      best = vod
    }
  }
  return best
}

interface Lookup {
  key: string
  running: boolean
  found: Vod[]
}

/** 播放页单独收集备用站点，不替换搜索页的关键词、结果或进度。 */
export function usePlayerSources(detail: VodDetail | undefined, siteKey: string, vodId: string) {
  const sites = useApp(s => s.sites)
  const search = useApp(s => s.search)
  const filter = useApp(s => s.settings?.filterCommentary ?? true)
  const title = detail?.vod_name?.trim() ?? ''
  const year = String(detail?.vod_year ?? '').match(/(?:19|20)\d{2}/)?.[0] ?? ''
  const keyword = sourceTitle(title)
  const key = JSON.stringify([siteKey, vodId, title, year])
  const [lookup, setLookup] = useState<Lookup>()
  const [manual, setManual] = useState({ key: '', attempt: 0 })
  const retry = manual.key === key ? manual.attempt : 0

  const eligible = useMemo(() => sites.filter(s =>
    s.key !== siteKey && s.enabled && s.searchable && !s.unsupported
  ).map(s => s.key), [sites, siteKey])

  const known = useMemo(() => {
    if (!detail || !title) return []
    const matches: Vod[] = [{ ...detail, siteKey, vod_id: vodId }]
    for (const result of search.results) {
      if (!eligible.includes(result.siteKey)) continue
      const match = bestAlternative(result, title, year, filter)
      if (match) matches.push(match)
    }
    return matches
  }, [search.results, detail, siteKey, vodId, title, year, filter, eligible])

  const sameSearch = search.wd === keyword ? search : undefined
  const waiting = search.running && (search.wd === title || !!sameSearch)
  const targets = useMemo(() => {
    if (waiting || known.length !== 1) return []
    // 搜索页刚刚用相同关键词查过的站点，无需重复访问。手动重试仍可重新查询。
    if (retry || !sameSearch) return eligible
    const checked = new Set(sameSearch.results.filter(r => r.ok).map(r => r.siteKey))
    return eligible.filter(id => !checked.has(id))
  }, [waiting, sameSearch, known.length, eligible, retry])

  useEffect(() => {
    if (!keyword || !targets.length) return
    const id = crypto.randomUUID()
    let active = true
    let off: (() => void) | undefined
    const found = new Map<string, Vod>()
    const collect = (result: SiteSearchResult) => {
      if (!active || !result.ok || found.has(result.siteKey) || !targets.includes(result.siteKey)) return
      const match = bestAlternative(result, title, year, filter)
      if (match) {
        found.set(result.siteKey, match)
        setLookup({ key, found: [...found.values()], running: true })
      }
    }
    const timer = setTimeout(async () => {
      setLookup({ key, found: [], running: true })
      off = window.api.search.onProgress(p => collect(p.result), id)
      try {
        const response = await window.api.search.run(keyword, { sites: targets, playerRequestId: id })
        if (active) response.results.forEach(collect)
      } catch {
        // 查找失败不影响正在播放的视频，保留已返回的候选和重试按钮。
      } finally {
        off?.()
        off = undefined
        if (active) setLookup({ key, found: [...found.values()], running: false })
      }
    }, 200)
    return () => {
      active = false
      clearTimeout(timer)
      if (off) {
        off()
        void window.api.search.cancel(id).catch(() => {})
      }
    }
  }, [key, keyword, title, year, filter, targets, retry])

  const current = lookup?.key === key ? lookup : undefined
  const sources = [...known, ...(current?.found ?? []).filter(v =>
    eligible.includes(v.siteKey) && !known.some(item => item.siteKey === v.siteKey)
  )]
  return {
    sources,
    finding: (!!targets.length && !!current?.running) || (waiting && known.length === 1),
    findSources: () => setManual({ key, attempt: retry + 1 })
  }
}

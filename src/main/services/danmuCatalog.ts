import type { DanmuCandidate, DanmuQuery } from '@shared/danmu'
import { getJson } from './danmuHttp'

const SEARCH = 'https://api.so.360kan.com'
const DETAIL = 'https://api.web.360kan.com/v1/detail'
const platforms = {
  qq: ['qq', 'v.qq.com'],
  qiyi: ['iqiyi', 'www.iqiyi.com'],
  imgo: ['mgtv', 'www.mgtv.com'],
  bilibili1: ['bilibili', 'www.bilibili.com'],
  youku: ['youku', 'v.youku.com']
} as const
type Site = keyof typeof platforms

interface SearchRow {
  titleTxt?: string
  title?: string
  year?: number | string
  cat_id?: number | string
  en_id?: string
  playlinks?: Partial<Record<Site, unknown>>
  seriesSite?: string
  seriesPlaylinks?: unknown
}

interface Album {
  title: string
  year?: string
  id: string
  cat: string
  site: Site
  episodes: DanmuCandidate[]
}

interface Link {
  url?: string
  playlink_num?: string | number
  c?: string
  name?: string
  pubdate?: string
  period?: string
}

/** 仅使用对应平台的播放页，保留定位视频所需的参数，移除推广参数。 */
function pageUrl(site: Site, raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 2048) return
  try {
    const url = new URL(raw.startsWith('//') ? 'https:' + raw : raw)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port ||
        url.hostname !== platforms[site][1] || url.pathname === '/') return
    const page = new URL('https://' + url.hostname)
    page.pathname = url.pathname
    for (const key of ['vid', 'tvid', 'cid', 'p', 'ep_id']) {
      const value = url.searchParams.get(key)
      if (value) page.searchParams.set(key, value)
    }
    return page.href
  } catch {
    return undefined
  }
}

function addLinks(album: Album, links: unknown, start = 1): void {
  if (!Array.isArray(links)) return
  for (const [index, raw] of links.entries()) {
    const link: Link = typeof raw === 'string' ? { url: raw } : raw
    const url = pageUrl(album.site, link?.url)
    if (!url) continue
    // 部分列表只有按顺序排列的链接，缺失或无效的地址仍占一个集号。
    const explicit = link.playlink_num ?? String(link.c ?? '').match(/_(\d+)$/)?.[1]
    const number = Number(explicit) || start + index
    let episode = '第' + number + '集'
    if (album.cat === '1') episode = '正片'
    if (album.cat === '3') {
      // 综艺的 playlink_num 是条目序号，包含预告、加更等，不能当成期号。
      const date = String(link.pubdate || link.period || '').match(/\d{4}-\d{2}-\d{2}/)?.[0]
      episode = [link.name, date].filter(Boolean).join(' ').trim().slice(0, 150)
      if (!episode) continue
    }
    album.episodes.push({ platform: platforms[album.site][0], title: album.title, year: album.year, episode, url })
  }
}

function readAlbums(rows: SearchRow[]): Album[] {
  const albums: Album[] = []
  for (const row of rows.slice(0, 12)) {
    const title = String(row?.titleTxt || row?.title || '').replace(/<[^>]*>/g, '').trim()
    const cat = String(row?.cat_id)
    if (!title || !['1', '2', '3', '4'].includes(cat)) continue
    const year = String(row.year ?? '').match(/(?:19|20)\d{2}/)?.[0]
    const id = typeof row.en_id === 'string' && /^[\w-]{1,80}$/.test(row.en_id) ? row.en_id : ''
    for (const site of Object.keys(platforms) as Site[]) {
      const links = row.playlinks?.[site]
      if (!links && row.seriesSite !== site) continue
      const album: Album = { title, year, id, cat, site, episodes: [] }
      if (cat === '1') addLinks(album, [links])
      else if (cat === '3') addLinks(album, links)
      // 电视剧和动漫的 playlinks 默认地址常常是最后一集，不能用它代替分集表。
      else if (row.seriesSite === site) addLinks(album, row.seriesPlaylinks)
      albums.push(album)
    }
  }
  return albums
}

/** 搜索结果通常只带一个平台的分集，其余平台一次批量查齐。 */
async function loadSeries(albums: Album[], signal: AbortSignal): Promise<void> {
  const missing = albums.filter(a => a.id && !a.episodes.length && (a.cat === '2' || a.cat === '4')).slice(0, 16)
  if (!missing.length) return
  const requests = missing.map(a => ({ cat_id: a.cat, ent_id: a.id, site: a.site }))
  const params = new URLSearchParams({ v_ap: '1', s: JSON.stringify(requests) })
  const result = await getJson(SEARCH + '/episodesv2?' + params, signal)
  if (!Array.isArray(result?.data)) throw new Error('分集目录暂不可用')
  for (const group of result.data) {
    const album = missing.find(a =>
      a.id === group?.ent_id && a.site === group.site && a.cat === String(group.cat_id))
    if (album) addLinks(album, group.seriesHTML?.seriesPlaylinks)
  }
}

async function loadDetail(album: Album, target: number, year: string | undefined, signal: AbortSignal): Promise<void> {
  const params = new URLSearchParams({ id: album.id, cat: album.cat, site: album.site })
  if (album.cat === '3') {
    const periodYear = year || album.year
    if (periodYear) params.set('year', periodYear)
  } else {
    // end 超过实际总集数会被拒绝。按需只补当前一集。
    params.set('start', String(target))
    params.set('end', String(target))
  }
  const result = await getJson(DETAIL + '?' + params, signal)
  const links = album.cat === '3' ? result?.data?.defaultepisode : result?.data?.allepidetail?.[album.site]
  addLinks(album, links, target)
}

export async function searchCatalog(query: DanmuQuery, signal: AbortSignal): Promise<DanmuCandidate[]> {
  signal.throwIfAborted()
  const title = query.title.trim()
  if (!title) return []
  const params = new URLSearchParams({ force_v: '1', kw: title, from: '', pageno: '1', v_ap: '1', tab: 'all' })
  const response = await getJson(SEARCH + '/index?' + params, signal)
  if (Number(response?.code) !== 0) throw new Error('影视目录搜索暂不可用')
  const rows = response.data?.longData?.rows
  if (!Array.isArray(rows) || !rows.length) return []
  const episode = query.episode.trim()
  const target = Number(episode.match(/^(?:第\s*|ep?\s*)?(\d{1,5})(?:[集话期]|\s|$)/i)?.[1]) || 0
  const dateYear = episode.match(/((?:19|20)\d{2})[-./]?\d{2}[-./]?\d{2}/)?.[1]
  const rank = (a: Album): number => Number(a.title === title) * 2 + Number(!!query.year && a.year === query.year)
  const albums = readAlbums(rows).sort((a, b) => rank(b) - rank(a))
  // 补充接口失败时仍可手选搜索页已有的分集，主动取消则立即停止。
  let failure: unknown
  const onFailure = (error: unknown): void => {
    signal.throwIfAborted()
    failure = error
  }
  await loadSeries(albums, signal).catch(onFailure)
  const details = albums.filter(a => {
    if (!a.id || a.cat === '1') return false
    if (a.cat === '3') return true
    return !a.episodes.length || (target && a.title === title && !a.episodes.some(e => e.episode === '第' + target + '集'))
  }).slice(0, 3)
  await Promise.all(details.map(a => loadDetail(a, target || 1, dateYear ?? query.year, signal).catch(onFailure)))
  signal.throwIfAborted()
  const seen = new Set<string>()
  const matches: DanmuCandidate[] = []
  const rest: DanmuCandidate[] = []
  for (const album of albums) {
    for (const candidate of album.episodes) {
      if (seen.has(candidate.url)) continue
      seen.add(candidate.url)
      const hit = candidate.episode === episode || (target && candidate.episode === '第' + target + '集')
      if (hit) matches.push(candidate)
      else if (rest.length < 1000) rest.push(candidate)
    }
  }
  if (!seen.size && failure) throw failure
  return [...matches, ...rest].slice(0, 1000)
}

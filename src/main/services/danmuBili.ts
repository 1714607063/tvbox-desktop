import { load } from 'cheerio'
import type { DanmuCandidate, DanmuItem, DanmuQuery } from '@shared/danmu'
import { getJson, getText } from './danmuHttp'
import { parseDanmu } from './danmuParser'

const API = 'https://api.bilibili.com'
const MAX_RESULTS = 1000

function episodeNumber(label: string): number | undefined {
  if (/预告|花絮|加更|特别篇|番外|精华|纯享/.test(label)) return
  const match = label.normalize('NFKC').trim().match(/^(?:第\s*|ep?\s*)?(\d{1,5})(?:[集话期]|\s|$)/i)
  return match ? Number(match[1]) : undefined
}

function numericId(value: unknown): string | undefined {
  const id = String(value ?? '')
  return /^[1-9]\d{0,14}$/.test(id) ? id : undefined
}

// 播放页只用于提取编号。不会向搜索结果或目录提供的地址直接发起请求。
function page(raw: string): URL | undefined {
  try {
    const url = new URL(raw.startsWith('//') ? 'https:' + raw : raw)
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
        !['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(url.hostname)) return
    return url
  } catch {
    return undefined
  }
}

/** 读取公开搜索页中带有剧集播放链接的影视卡片，跳过普通投稿和混剪结果。 */
export async function searchBili(query: DanmuQuery, signal: AbortSignal): Promise<DanmuCandidate[]> {
  signal.throwIfAborted()
  const keyword = query.title.trim()
  if (!keyword) return []
  const html = await getText('https://search.bilibili.com/all?' + new URLSearchParams({ keyword }), signal)
  signal.throwIfAborted()
  const $ = load(html)
  if (/安全验证|访问受限|浏览器下载建议/.test($('title').text())) throw new Error('哔哩哔哩搜索暂不可用')
  const wanted = episodeNumber(query.episode)
  const results = new Map<string, DanmuCandidate>()
  for (const node of $('.media-card')) {
    const card = $(node)
    const heading = card.find('a.text_ellipsis').first()
    const title = heading.text().trim().slice(0, 150)
    if (!title) continue
    const year = card.find('.media-card-content-head-label').text().match(/(?:19|20)\d{2}/)?.[0]
    const movie = card.find('.media-card-content-head-title-tag').text().trim() === '电影'
    if (movie && wanted !== undefined && wanted > 1) continue
    // 电影的封面、片名与观看按钮通常指向同一正片。剧集按分集按钮文字定位，不按顺序猜集号。
    const links = movie ? heading : card.find('a[href*="/bangumi/play/ep"]')
    for (const link of links) {
      const path = page($(link).attr('href') ?? '')?.pathname
      if (!path || !/^\/bangumi\/play\/(?:ep|ss)[1-9]\d{0,14}\/?$/.test(path)) continue
      const label = movie ? '正片' : $(link).find('button').first().text().trim()
      const number = episodeNumber(label)
      if (!label || (!movie && wanted !== undefined && wanted !== number)) continue
      const episode = /^\d{1,5}$/.test(label) ? '第' + number + '集' : label.slice(0, 150)
      const url = 'https://www.bilibili.com' + path.replace(/\/$/, '')
      results.set(url, { platform: 'bilibili', title, episode, year, url })
      if (results.size >= MAX_RESULTS) return [...results.values()]
    }
  }
  return [...results.values()]
}

interface Episode {
  id: number
  cid: number
  title: string
}

async function seasonCid(url: URL, label: string, signal: AbortSignal): Promise<string | undefined> {
  const match = url.pathname.match(/^\/bangumi\/(?:play\/(ep|ss)|media\/(md))([1-9]\d{0,14})\/?$/)
  if (!match) return
  const [, type, media, id] = match
  let seasonId: string | undefined = id
  if (media) {
    const review = await getJson(API + '/pgc/review/user?media_id=' + id, signal)
    seasonId = numericId(review?.result?.media?.season_id)
    if (!seasonId) return
  }
  const epId = type === 'ep' ? id : url.searchParams.get('ep_id')
  const key = type === 'ep' ? 'ep_id=' + id : 'season_id=' + seasonId
  const data = await getJson(API + '/pgc/view/web/season?' + key, signal)
  const episodes: Episode[] = data?.result?.episodes
  if (data?.code !== 0 || !Array.isArray(episodes)) return
  if (epId) return numericId(episodes.find(ep => String(ep?.id) === epId)?.cid)
  const number = episodeNumber(label)
  const selected = number === undefined
    ? episodes.find(ep => ep?.title === label) ?? (episodes.length === 1 ? episodes[0] : undefined)
    : episodes.find(ep => episodeNumber(String(ep?.title)) === number)
  return numericId(selected?.cid)
}

async function videoCid(url: URL, signal: AbortSignal): Promise<string | undefined> {
  const match = url.pathname.match(/^\/video\/(?:(BV[a-zA-Z0-9]{10})|av([1-9]\d{0,14}))\/?$/)
  if (!match) return
  const part = numericId(url.searchParams.get('p') ?? '1')
  if (!part) return
  const key = match[1] ? 'bvid=' + match[1] : 'aid=' + match[2]
  const data = await getJson(API + '/x/web-interface/view?' + key, signal)
  const pages: { page: number; cid: number }[] = data?.data?.pages
  if (data?.code !== 0 || !Array.isArray(pages)) return
  return numericId(pages.find(row => String(row?.page) === part)?.cid)
}

export async function readBiliDanmu(candidate: DanmuCandidate, signal: AbortSignal): Promise<DanmuItem[]> {
  signal.throwIfAborted()
  const url = page(candidate.url)
  if (candidate.platform !== 'bilibili' || !url) throw new Error('无效的哔哩哔哩播放地址')
  const cid = url.pathname.startsWith('/video/')
    ? await videoCid(url, signal)
    : await seasonCid(url, candidate.episode, signal)
  signal.throwIfAborted()
  if (!cid) throw new Error('找不到对应的哔哩哔哩分集')
  const xml = await getText(API + '/x/v1/dm/list.so?oid=' + cid, signal)
  signal.throwIfAborted()
  if (/<i(?:\s|>)/.test(xml) && !/<d\s/.test(xml)) return []
  return parseDanmu(xml)
}

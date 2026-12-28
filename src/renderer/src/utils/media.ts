import type { Episode, Line, VodDetail } from '@shared/types'

/** 看起来像视频直链的地址；不是直链的大概率得走解析接口（M4）或外部播放器 */
export function isDirectMedia(url: string): boolean {
  return /\.(m3u8|mp4|flv|mkv|ts|avi|mov|webm|m4v|rmvb|wmv|mp3|m4a)(\?|#|$)/i.test(url)
}

export function isHls(url: string): boolean {
  return /\.m3u8(\?|#|$)/i.test(url) || /\/hls\//i.test(url)
}

/**
 * 挑一条默认线路：优先第一条「地址看起来能直接播」的线路。
 *
 * 实测发现采集站常把网页分享地址放在第 1 条线路，真正的 m3u8 在第 2 条
 * （例如量子资源的 liangzi 给的是 /share/xxx 分享页，lzm3u8 才是 index.m3u8）。
 * 直接播第 0 条会黑屏，所以这里先扫一遍。全都不是直链时退回第 0 条，
 * 交给外部播放器或后续的解析接口。
 */
export function pickPlayableLine(lines: Line[]): number {
  if (!lines.length) return 0
  const index = lines.findIndex((l) => l.episodes.length > 0 && isDirectMedia(l.episodes[0].url))
  return index >= 0 ? index : 0
}

// 不同片源可能使用「第02集」「2」「EP02」等写法，也可能倒序列集。
function episodeNumber(name: string): number | undefined {
  const match = /^(?:第|EP)?\s*(\d+)\s*(?:集|话|期)?$/i.exec(name.trim())
  return match ? Number(match[1]) : undefined
}

/** 用片名、年份和集号关联本地弹幕，临时播放地址和线路切换不影响归档。 */
export function danmuTrackKey(detail: VodDetail, lineIndex: number, epIndex: number): string {
  const normalize = (value: string): string => value.trim().replace(/\s+/g, ' ').toLowerCase()
  const title = normalize(detail.vod_name)
  const episodes = detail.lines[lineIndex]?.episodes ?? []
  const label = (name: string): string | number => episodeNumber(name) ?? normalize(name)
  const part = label(episodes[epIndex]?.name ?? '')
  // 部分线路给每一集都取名「正片」。遇到重复标签再按位置区分。
  const repeated = episodes.some((item, index) => index !== epIndex && label(item.name) === part)
  return JSON.stringify([
    title || [detail.siteKey, detail.vod_id], String(detail.vod_year ?? '').trim(),
    part, repeated || part === '' ? epIndex : null
  ])
}

/** 换源时先匹配当前集，再按位置兼容没有集号的片源。同等条件优先直链。 */
export function pickSourceEpisode(lines: Line[], current: Episode) {
  const number = episodeNumber(current.name)
  const candidates = lines.map((line, lineIndex) => {
    const match = line.episodes.findIndex((ep) =>
      ep.name === current.name || (number !== undefined && episodeNumber(ep.name) === number)
    )
    const epIndex = match >= 0 ? match : current.index
    const episode = line.episodes[epIndex]
    if (!episode?.url) return
    if (match < 0 && number !== undefined && episodeNumber(episode.name) !== undefined) return
    return { lineIndex, epIndex, matched: match >= 0, direct: isDirectMedia(episode.url) }
  }).filter((item) => item !== undefined)
  return candidates.find((item) => item.matched && item.direct)
    ?? candidates.find((item) => item.matched)
    ?? candidates.find((item) => item.direct)
    ?? candidates[0]
}

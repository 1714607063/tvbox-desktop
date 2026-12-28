import { createHash } from 'node:crypto'
import type { DanmuCandidate, DanmuQuery } from '@shared/danmu'
import { danmuRequest } from './danmuHttp'
import { parseDanmu } from './danmuParser'
import { decodeResponse } from './http'

const OFFICIAL = 'https://api.dandanplay.net'

/** 兼容服务保留路径前缀，官方凭证只用于官方域名，不交给渲染进程。 */
export function dandanClient(address: string) {
  const appId = process.env.DANDANPLAY_APP_ID?.trim()
  const secret = process.env.DANDANPLAY_APP_SECRET?.trim()
  if (!address && !(appId && secret)) return undefined
  const base = new URL(address || OFFICIAL)
  if (base.username || base.password || base.search || base.hash || !/^https?:$/.test(base.protocol)) {
    throw new Error('请检查弹弹play 兼容服务地址')
  }
  const official = base.origin === OFFICIAL
  if (official && !(appId && secret)) throw new Error('弹弹play 官方服务需要应用凭证')
  const root = base.href.replace(/\/+$/, '').replace(/\/api\/v2$/i, '')
  async function get(path: string, params: Record<string, string>, signal: AbortSignal) {
    const url = new URL(root + '/api/v2/' + path)
    url.search = new URLSearchParams(params).toString()
    const headers: Record<string, string> = {}
    if (official && appId && secret) {
      const time = String(Math.floor(Date.now() / 1000))
      headers['X-AppId'] = appId
      headers['X-Timestamp'] = time
      headers['X-Signature'] = createHash('sha256').update(appId + time + url.pathname + secret).digest('base64')
    }
    return decodeResponse(await danmuRequest(url.href, signal, { origin: base.origin, headers, official }))
  }
  return {
    root,
    async search(query: DanmuQuery, signal: AbortSignal): Promise<DanmuCandidate[]> {
      const number = /^(?:第|ep?)?\s*0*(\d+)\s*(?:集|话|期)?$/i.exec(query.episode.trim())
      const params: Record<string, string> = { anime: query.title }
      if (number) params.episode = number[1]
      const data = JSON.parse(await get('search/episodes', params, signal))
      if (data?.success === false || !Array.isArray(data?.animes)) throw new Error('弹弹play 查询失败')
      const output: DanmuCandidate[] = []
      for (const work of data.animes) {
        if (typeof work?.animeTitle !== 'string' || !Array.isArray(work.episodes)) continue
        for (const ep of work.episodes) {
          const id = String(ep?.episodeId ?? '')
          if (!/^[\w-]{1,100}$/.test(id)) continue
          output.push({
            platform: 'dandan', url: id, title: work.animeTitle,
            episode: String(ep.episodeTitle || ep.episodeNumber || '正片'),
            year: String(work.year || work.startDate || '').match(/\d{4}/)?.[0]
          })
          if (output.length >= 1000) return output
        }
      }
      return output
    },
    async read(id: string, signal: AbortSignal) {
      if (!/^[\w-]{1,100}$/.test(id)) throw new Error('无效的弹幕库编号')
      return parseDanmu(await get('comment/' + id, { withRelated: 'true' }, signal))
    }
  }
}

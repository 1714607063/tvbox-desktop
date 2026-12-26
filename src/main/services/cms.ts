import { load } from 'cheerio'
import type { Site } from '@shared/types'
import { parseLooseJson } from './http'

export interface CmsQuery {
  ac?: 'list' | 'detail' | 'videolist'
  wd?: string
  pg?: number | string
  t?: number | string
  ids?: number | string
  h?: string
  filters?: Record<string, string>
}

type Params = Record<string, string | number | undefined>

const SLOTS: Record<string, string> = {
  kw: 'wd', key: 'wd', keyword: 'wd', page: 'pg',
  type: 't', typeid: 't', class: 't', id: 'ids'
}

/** 先替换模板，再补齐未使用的参数。保留原有鉴权参数，避免 ac、ids 等重复。 */
function buildUrl(api: string, query: Params, otherTypes: string[] = []): string {
  const used = new Set<string>()
  const rendered = api.replace(
    /\{(ac|wd|kw|key|keyword|pg|page|t|type|typeid|class|ids|id|h|filter|ext|extend|play|flag|quick)\}/gi,
    (_, name: string) => {
      const key = SLOTS[name.toLowerCase()] ?? name.toLowerCase()
      used.add(key)
      return encodeURIComponent(String(query[key] ?? ''))
    }
  )
  const url = new URL(rendered)
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || used.has(key)) continue
    if (value === '' && url.searchParams.has(key)) continue
    url.searchParams.set(key, String(value))
  }
  if (!used.has('t')) {
    for (const id of otherTypes) url.searchParams.append('t', id)
  }
  return url.toString()
}

/**
 * T4 的站点配置用 extend，分类筛选条件用 ext。首页同时返回分类和推荐，
 * 不能像普通 CMS 一样发 ac=detail，否则有些服务会当作空的详情请求。
 */
function requestParams(site: Site, query: CmsQuery): Params {
  const { ac, wd, pg, t, ids, h, filters } = query
  if (site.protocol === 't4') {
    const extend = site.ext
    if (ids !== undefined) return { ac: 'detail', ids, extend }
    if (wd !== undefined) return { ac: 'detail', wd, pg, quick: 'false', extend }
    if (t !== undefined && t !== '') {
      const ext = filters && Object.keys(filters).length
        ? Buffer.from(JSON.stringify(filters), 'utf8').toString('base64')
        : ''
      return { ac: 'detail', filter: 'true', t, pg, ext, extend }
    }
    return { filter: 'true', extend }
  }

  // XML 搜索只给关键词和页码。分类树仍用 list，其余内容用 videolist。
  const params: Params = { ac, wd, pg, t: t === '' ? undefined : t, ids, h }
  if (site.protocol === 'xml' && ac !== 'list') {
    params.ac = wd === undefined ? 'videolist' : undefined
  }
  if (params.t !== undefined && filters && Object.keys(filters).length) {
    params.f = JSON.stringify(filters)
  }
  return params
}

export function buildCmsUrl(site: Site, query: CmsQuery): string {
  return buildUrl(site.api, requestParams(site, query))
}

export function buildCmsBrowseUrl(
  site: Site, ac: string, types: string[], pg: number, filters?: Record<string, string>
): string {
  // 普通 CMS 基地址沿用多 t 的写法，模板和 T4 每次只取一个分类。
  const [t, ...rest] = types.filter(Boolean)
  const params = requestParams(site, { ac: ac as CmsQuery['ac'], t, pg, filters })
  return buildUrl(site.api, params, site.protocol === 't4' ? [] : rest)
}

export function buildT4PlayUrl(site: Site, flag: string, id: string): string {
  return buildUrl(site.api, { play: id, flag, extend: site.ext })
}

type Payload = Record<string, unknown>

/** 老版采集接口把分类放在 class/ty，播放线路放在 video/dl/dd。 */
function parseXml(text: string): Payload {
  const $ = load(text, { xml: { lowerCaseTags: true, lowerCaseAttributeNames: true } })
  const list = $('list').first()
  const classes = $('class > ty, class > type').toArray().map((el) => {
    const node = $(el)
    return {
      type_id: node.attr('id') ?? node.attr('type_id'),
      type_pid: node.attr('pid') ?? node.attr('type_pid') ?? '0',
      type_name: node.attr('name') || node.text().trim()
    }
  })
  const videos = $('video, list > vod, list > item').toArray().map((el) => {
    const node = $(el)
    const get = (selector: string): string => node.children(selector).first().text().trim()
    const groups = node.find('dd').toArray().map((dd) => ({
      from: $(dd).attr('flag') || $(dd).attr('from') || '',
      url: $(dd).text().trim()
    })).filter((line) => line.url)
    return {
      vod_id: get('id,vod_id') || node.attr('id'),
      vod_name: get('name,vod_name,title'),
      vod_pic: get('pic,vod_pic'),
      vod_remarks: get('note,remarks,vod_remarks'),
      vod_year: get('year,vod_year'),
      vod_area: get('area,vod_area'),
      vod_actor: get('actor,vod_actor'),
      vod_director: get('director,vod_director'),
      vod_content: get('des,content,vod_content'),
      vod_score: get('score,vod_score'),
      type_id: get('tid,type_id'),
      type_name: get('type,type_name'),
      vod_play_from: groups.map((line) => line.from).join('$$$') || get('vod_play_from,from'),
      vod_play_url: groups.map((line) => line.url).join('$$$') || get('vod_play_url,play_url'),
      vod_play_note: get('vod_play_note')
    }
  })
  if ($('html').length || (!list.length && !classes.length && !videos.length && !$('code').length)) {
    throw new Error('没有找到 XML 采集接口的分类或影片列表')
  }
  return {
    code: $('code').first().text().trim() || $('rss').attr('code'),
    msg: $('msg').first().text().trim(),
    class: classes,
    page: list.attr('page'),
    pagecount: list.attr('pagecount'),
    limit: list.attr('pagesize'),
    total: list.attr('recordcount'),
    list: videos
  }
}

function record(value: unknown): value is Payload {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 响应按实际内容识别，兼容标称 XML 但返回 JSON 的接口和 JSONP 外层。 */
export function parseCmsResponse(text: string): Payload {
  const body = text.trim()
  if (body.startsWith('<')) return parseXml(body)

  const jsonp = /^[\w$.]+\s*\(([\s\S]*)\)\s*;?$/.exec(body)
  const parsed = parseLooseJson(jsonp?.[1] ?? body)
  if (Array.isArray(parsed)) return { list: parsed.filter(record) }
  if (!record(parsed)) throw new Error('采集接口未返回有效数据')
  const data = parsed.data ?? parsed.result
  const payload = record(data) ? { ...data, ...parsed } : parsed
  const rows = payload.list ?? (Array.isArray(data) ? data : undefined)
  if (rows != null) return { ...payload, list: asArray(rows).filter(record) }
  if (payload.vod_id !== undefined) return { ...payload, list: [payload] }
  return payload
}

/** 归一化苹果CMS 返回，容忍 code 为 1 / "1" / "ok" 等写法 */
export function isCmsOk(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false
  const code = (payload as Record<string, unknown>).code
  if (code === undefined || code === null || code === '') return true
  const s = String(code).toLowerCase()
  return s === '1' || s === 'true' || s === 'ok' || s === 'success' || s === '200'
}

export function asArray<T = unknown>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[]
  if (value && typeof value === 'object') return [value as T]
  return []
}

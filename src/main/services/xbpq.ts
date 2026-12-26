import type { Episode, Line, Site, Vod, VodDetail } from '@shared/types'
import { decodeResponse, normalizeHeader, request } from './http'
import { parseSubscriptionText } from './subscription'

type Rules = Record<string, unknown>
const MAX_RULE_BYTES = 512 * 1024
const MAX_PAGE_BYTES = 4 * 1024 * 1024
const SEP = /&&|\$\$/

function get(rules: Rules, ...keys: string[]): string {
  for (const key of keys) {
    const value = rules[key]
    if (typeof value === 'string' && value.trim()) {
      if (value.length > 4096) throw new Error('XBPQ 单条规则过长')
      return value.trim()
    }
  }
  return ''
}

function httpUrl(value: string, base?: string): string {
  if (!value || value.startsWith('#')) return ''
  const url = URL.parse(value.replaceAll('&amp;', '&').replaceAll('\\/', '/'), base)
  return url && /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : ''
}

function plain(value: string): string {
  return value.replace(/<[^<>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
}

function requestHeader(raw: unknown): Record<string, string> {
  if (raw === '手机') {
    return { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36' }
  }
  if (typeof raw !== 'string' || !raw.includes('$')) return normalizeHeader(raw)
  return normalizeHeader(raw.split('#').flatMap((pair) => {
    const index = pair.indexOf('$')
    return index > 0 ? [pair.slice(0, index).trim(), pair.slice(index + 1).trim()] : []
  }))
}

/** 每次调用共用一个超时预算。远程 ext 只接受 HTTP(S) 文本数据，不加载 jar。 */
async function context(site: Site) {
  const deadline = Date.now() + Math.min(20, Math.max(0.01, site.timeout || 15)) * 1000
  const remaining = (): number => {
    const seconds = (deadline - Date.now()) / 1000
    if (seconds <= 0) throw new Error('XBPQ 请求超时')
    return seconds
  }
  let text = site.ext?.trim() ?? ''
  let base = /^https?:\/\//i.test(text) ? httpUrl(text) : ''
  if (base) {
    const res = await request(base, { timeout: remaining(), maxBytes: MAX_RULE_BYTES, header: site.header })
    base = res.finalUrl
    text = decodeResponse(res)
  } else if (!text.startsWith('{') || Buffer.byteLength(text) > MAX_RULE_BYTES) {
    throw new Error('XBPQ 需要内嵌 JSON 规则或 HTTP(S) 规则地址')
  }
  const raw = parseSubscriptionText(text)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('XBPQ 规则应为对象')
  const rules = raw as Rules
  const home = httpUrl(get(rules, '主页url', '主页URL', '主页'), base || undefined)
    || httpUrl(get(rules, '分类url', '分类URL')) || base
  const page = async (target: string, body?: string) => {
    const url = httpUrl(target, home || undefined)
    if (!url) throw new Error('XBPQ 缺少有效的 HTTP(S) 页面地址，请检查主页及链接规则')
    const header = { ...requestHeader(rules.请求头), ...site.header }
    if (body !== undefined) header['Content-Type'] = 'application/x-www-form-urlencoded'
    const res = await request(url, {
      method: body === undefined ? 'GET' : 'POST', body, header,
      maxBytes: MAX_PAGE_BYTES, timeout: remaining()
    })
    return { url: res.finalUrl, html: decodeResponse(res, get(rules, '编码', '网页编码')) }
  }
  return { rules, page }
}

/** 字面量取值，不把订阅中的字符串作为正则或脚本执行。 */
function field(text: string, rule: string): string {
  if (!rule) return ''
  const [expression, replace] = rule.split('[替换:', 2)
  const parts = SEP.test(expression) ? expression.split('+', 8) : [expression]
  let value = ''
  for (const part of parts) {
    const [left, right] = part.split(SEP, 2)
    if (right === undefined) {
      value += left
      continue
    }
    let start = text.indexOf(left)
    if (start < 0) return ''
    start += left.length
    const end = right ? text.indexOf(right, start) : text.length
    if (end < 0) return ''
    value += text.slice(start, Math.min(end, start + 16_384))
  }
  if (replace) {
    for (const pair of replace.split(']', 1)[0].split('#', 12)) {
      const [from, to] = pair.split('>>', 2)
      if (!from || to === undefined || to.length > 128) continue
      value = value.slice(0, 16_384).replaceAll(from, () => to === '空' ? '' : to).slice(0, 16_384)
    }
  }
  return value.trim()
}

function scope(text: string, rule: string): string {
  if (!rule) return text
  const [left, right] = rule.split(SEP, 2)
  if (right === undefined) throw new Error('XBPQ 二次截取仅支持起止分隔符')
  const index = text.indexOf(left)
  const start = index + left.length
  const end = right ? text.indexOf(right, start) : text.length
  return index < 0 || end < 0 ? '' : text.slice(start, end)
}

/** 组内保留边界，便于同时提取标签属性和文本。被筛掉的组保留空位，保证线路按原序配对。 */
function blocks(text: string, rule: string, limit: number): string[] {
  const [left, right] = rule.split(/\[(?:包含|不包含|排序|替换):/, 1)[0].split(SEP, 2)
  if (!left || !right) throw new Error('XBPQ 数组规则需要起止分隔符，例如 <li>&&</li>')
  const include = /\[包含:([^\]]+)\]/.exec(rule)?.[1].split('#', 16)
  const exclude = /\[不包含:([^\]]+)\]/.exec(rule)?.[1].split('#', 16)
  const out: string[] = []
  let pos = 0
  while (out.length < limit) {
    const start = text.indexOf(left, pos)
    if (start < 0) break
    const end = text.indexOf(right, start + left.length)
    if (end < 0) break
    pos = end + right.length
    const part = text.slice(start, pos)
    const match = (word: string) => part.includes(word)
    out.push((include && !include.some(match)) || exclude?.some(match) ? '' : part)
  }
  return out
}

function baseVod(site: Site, id: string, name: string): Vod {
  return {
    vod_id: id, vod_name: name, vod_pic: '', vod_remarks: '', vod_year: '', vod_area: '',
    vod_actor: '', vod_director: '', type_name: '', vod_score: '',
    siteKey: site.key, siteName: site.name, sourceId: site.sourceId
  }
}

function link(text: string, rule: string, prefix: string, suffix: string, base: string): string {
  const value = rule ? field(text, rule) : field(text, 'href="&&"') || field(text, "href='&&'")
  return value ? httpUrl(prefix + value + suffix, base) : ''
}

export async function searchXbpq(site: Site, wd: string, limit: number): Promise<Vod[]> {
  const { rules, page } = await context(site)
  const template = get(rules, '搜索url', '搜索URL', '搜索地址')
  const search = (name: string) => get(rules, '搜索' + name, name)
  const array = search('数组')
  if (!/\{(?:wd|kw|keyword|key)\}/i.test(template) || !array) {
    throw new Error('XBPQ 搜索需要包含 {wd} 的搜索url 和搜索数组或数组')
  }
  const [target, body] = template.replace(/\{(?:wd|kw|keyword|key)\}/gi, () => encodeURIComponent(wd))
    .replace(/\{(?:pg|page|catePg)\}/gi, '1').split(/;post;/i, 2)
  const { html, url } = await page(target, body)
  const rows = blocks(scope(html, search('二次截取')), array, 500)
  const seen = new Set<string>()
  const out: Vod[] = []
  for (const row of rows) {
    if (out.length >= limit) break
    if (!row) continue
    const id = link(row, search('链接'), search('链接前缀'), search('链接后缀'), url)
    if (!id || seen.has(id)) continue
    const name = plain(field(row, search('标题') || 'title="&&"') || field(row, 'alt="&&"') || row)
    if (!name) continue
    const pic = field(row, search('图片') || 'data-original="&&"') || field(row, 'data-src="&&"') || field(row, 'src="&&"')
    seen.add(id)
    out.push({
      ...baseVod(site, id, name),
      vod_pic: httpUrl(pic, url),
      vod_remarks: plain(field(row, search('副标题')))
    })
  }
  return out
}

export async function detailXbpq(site: Site, id: string): Promise<VodDetail> {
  const { rules, page } = await context(site)
  const rule = (...keys: string[]) => get(rules, ...keys)
  const group = rule('播放数组')
  const list = rule('播放列表')
  if (!group && !list) throw new Error('XBPQ 缺少播放数组或播放列表')
  const { html, url } = await page(id)
  const labels = rule('线路数组')
    ? blocks(scope(html, rule('线路二次截取')), rule('线路数组'), 32) : []
  const section = scope(html, rule('播放二次截取'))
  const groups = group ? blocks(section, group, 32) : [section]
  const lines: Line[] = []
  let budget = 2000
  for (const [i, part] of groups.entries()) {
    if (!part || labels[i] === '' || budget <= 0) continue
    const label = labels[i] ?? ''
    const name = plain(field(label, rule('线路标题') || '>&&<') || label) || '线路' + (i + 1)
    const episodes: Episode[] = []
    const rows = blocks(scope(part, rule('列表二次截取')), list || '<a&&</a>', budget)
    budget -= rows.length
    for (const row of rows) {
      if (!row) continue
      const href = link(row, rule('播放链接'), rule('播放链接前缀'), rule('播放链接后缀'), url)
      if (!href) continue
      const title = plain(field(row, rule('播放标题')) || row) || '第' + (episodes.length + 1) + '集'
      episodes.push({ name: title, url: href, index: episodes.length })
    }
    if (episodes.length) lines.push({ name, episodes })
  }
  if (!lines.length) throw new Error('XBPQ 未提取到剧集，请检查播放数组、播放列表和播放链接')
  const info = (...keys: string[]) => plain(field(html, rule(...keys)))
  const name = info('详情标题', '影片标题', '影片名称') || plain(field(html, '<h1>&&</h1>') || field(html, '<title>&&</title>'))
  return {
    ...baseVod(site, id, name || site.name),
    vod_pic: httpUrl(field(html, rule('详情图片', '影片图片', '图片')), url),
    vod_content: info('简介', '影片简介'), vod_actor: info('主演', '演员'), vod_director: info('导演'),
    vod_area: info('影片地区', '地区'), vod_year: info('影片年代', '年份'), type_name: info('影片类型'),
    vod_score: info('影片评分', '评分'), vod_remarks: info('影片状态'), lines
  }
}

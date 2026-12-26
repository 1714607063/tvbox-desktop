import { load } from 'cheerio'
import type { Episode, Line, Site, Vod, VodDetail } from '@shared/types'
import { decodeResponse, normalizeHeader, request } from './http'
import { parseSubscriptionText } from './subscription'

type Rules = Record<string, unknown>
const MAX_RULE_BYTES = 512 * 1024
const MAX_PAGE_BYTES = 4 * 1024 * 1024
const SEP = /&&|\$\$/

/** 规则缺失或当前解析器无法识别，不能据此判定站点离线。 */
export class XbpqRuleError extends Error {}

function get(rules: Rules, ...keys: string[]): string {
  for (const key of keys) {
    const value = rules[key]
    if (typeof value === 'string' && value.trim()) {
      if (value.length > 4096) throw new XbpqRuleError('XBPQ 单条规则过长')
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

function parseRules(text: string): Rules {
  let raw: unknown
  try { raw = parseSubscriptionText(text) } catch {
    throw new XbpqRuleError('XBPQ 规则解析失败，请检查 ext 是否为 JSON 规则')
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new XbpqRuleError('XBPQ 规则应为对象')
  return raw as Rules
}

function ruleHome(rules: Rules, base?: string): string {
  const category = httpUrl(get(rules, '分类url', '分类URL'))
  // 分类地址可能带有模板和分页字段。自动发现只使用站点域名，不能把托管规则的仓库当作影视站。
  return httpUrl(get(rules, '主页url', '主页URL', '主页'), base)
    || (category ? new URL(category).origin + '/' : '')
}

function displayAddress(home: string, search = '', base?: string): string {
  // 不展示请求参数、搜索模板或 POST 正文。
  const url = URL.parse(home || httpUrl(search.split(/;post;/i, 1)[0], base))
  return url ? url.origin + (home ? url.pathname : '/') : ''
}

/** 列表加载时不发请求。远程规则先显示规则文件地址，测试时再从规则中取站点地址。 */
export function xbpqAddress(ext: string): string {
  const text = ext.trim()
  if (!text.startsWith('{')) return displayAddress(httpUrl(text))
  if (Buffer.byteLength(text) > MAX_RULE_BYTES) return ''
  try {
    const rules = parseRules(text)
    return displayAddress(ruleHome(rules), get(rules, '搜索url', '搜索URL', '搜索地址'))
  } catch {
    return ''
  }
}

function plain(value: string): string {
  return value.replace(/<[^<>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
}

function requestHeader(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || /^[\[{]/.test(raw.trim())) return normalizeHeader(raw)
  return normalizeHeader(raw.split('#').flatMap((pair) => {
    if (pair.trim() === '手机') {
      return ['User-Agent', 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36']
    }
    const index = pair.indexOf('$')
    return index > 0 ? [pair.slice(0, index).trim(), pair.slice(index + 1).trim()] : []
  }))
}

async function fetchXbpq(stage: string, url: string, options: Parameters<typeof request>[1]) {
  try {
    return await request(url, options)
  } catch (error) {
    const err = error as Error
    // 保留连接失败原因，避免把请求地址、订阅参数或堆栈带到界面。
    let reason = err.message
    if (reason === 'fetch failed') {
      const code = (err.cause as NodeJS.ErrnoException | undefined)?.code ?? ''
      if (/^(ENOTFOUND|EAI_AGAIN)$/.test(code)) reason = '域名解析失败'
      else if (/CERT|TLS|SSL/.test(code)) reason = 'TLS 或证书校验失败'
      else if (/TIMEOUT|TIMEDOUT/.test(code)) reason = '连接超时'
      else if (code === 'ECONNREFUSED') reason = '连接被拒绝'
      else if (/^(ECONNRESET|UND_ERR_SOCKET)$/.test(code)) reason = '连接中断'
      else reason = '网络连接失败'
    }
    throw new Error(`XBPQ ${stage}失败（${reason}）`, { cause: err })
  }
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
    const res = await fetchXbpq('下载规则', base, { timeout: remaining(), maxBytes: MAX_RULE_BYTES, header: site.header })
    base = res.finalUrl
    text = decodeResponse(res)
  } else if (!text.startsWith('{') || Buffer.byteLength(text) > MAX_RULE_BYTES) {
    throw new XbpqRuleError('XBPQ 需要内嵌 JSON 规则或 HTTP(S) 规则地址')
  }
  const rules = parseRules(text)
  const home = ruleHome(rules, base || undefined)
  const page = async (target: string, body?: string, stage = '请求搜索页') => {
    const url = httpUrl(target, home || base || undefined)
    if (!url) throw new XbpqRuleError('XBPQ 缺少有效的 HTTP(S) 页面地址，请检查主页及链接规则')
    const header = { ...requestHeader(rules.请求头), ...site.header }
    if (body !== undefined) header['Content-Type'] = 'application/x-www-form-urlencoded'
    const res = await fetchXbpq(stage, url, {
      method: body === undefined ? 'GET' : 'POST', body, header,
      maxBytes: MAX_PAGE_BYTES, timeout: remaining()
    })
    return { url: res.finalUrl, html: decodeResponse(res, get(rules, '编码', '网页编码')) }
  }
  return { rules, page, home, base }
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
  if (right === undefined) throw new XbpqRuleError('XBPQ 二次截取仅支持起止分隔符')
  const index = text.indexOf(left)
  const start = index + left.length
  const end = right ? text.indexOf(right, start) : text.length
  return index < 0 || end < 0 ? '' : text.slice(start, end)
}

/** 组内保留边界，便于同时提取标签属性和文本。被筛掉的组保留空位，保证线路按原序配对。 */
function blocks(text: string, rule: string, limit: number): string[] {
  const [left, right] = rule.split(/\[(?:包含|不包含|排序|替换):/, 1)[0].split(SEP, 2)
  if (!left || !right) throw new XbpqRuleError('XBPQ 数组规则需要起止分隔符，例如 <li>&&</li>')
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

type Page = { html: string; url: string }

/** 专用搜索字段优先，其次用通用字段中的「||搜索--」分支，最后才用默认分支。 */
function searchField(rules: Rules, name: string): string {
  const value = get(rules, '搜索' + name, name)
  if (!value.includes('||')) return value
  const variants = value.split('||')
  const selected = variants.find((s) => /^搜索(?:--|–)/.test(s.trim())) ?? variants[0]
  return selected.trim().replace(/^[^&|<>]{1,24}?(?:--|–)/, '').trim()
}

function searchRequest(template: string, wd: string): [string, string?] {
  const keyword = encodeURIComponent(wd)
  let rendered = template.replace(/\{(?:pg|page|catePg)\}/gi, '1')
  if (/\{(?:wd|kw|keyword|key|searchword)\}/i.test(rendered)) {
    rendered = rendered.replace(/\{(?:wd|kw|keyword|key|searchword)\}/gi, () => keyword)
  } else if (/(?:[?&]|;post;)(?:wd|kw|q|keyword|key|searchword)=(?=&|$)/i.test(rendered)) {
    rendered = rendered.replace(/(?:[?&]|;post;)(?:wd|kw|q|keyword|key|searchword)=(?=&|$)/i, s => s + keyword)
  } else {
    throw new XbpqRuleError('XBPQ 搜索地址缺少关键词占位符 {wd}')
  }
  const [target, body] = rendered.split(/;post;/i, 2)
  return [target, body]
}

/** 仅使用同源搜索表单。忽略登录表单、页面脚本、跨域地址和无关的隐藏字段。 */
function searchForm({ html, url }: Page, wd: string): [string, string?] | undefined {
  const $ = load(html)
  for (const form of $('form').slice(0, 40).toArray()) {
    const node = $(form)
    if (node.find('input[type=password]').length) continue
    const key = node.find('input[name]').toArray().find((el) =>
      /^(?:wd|searchword|keyword|keywords|kw|q|searchkey|search)$/i.test(el.attribs.name) &&
      !/^(?:hidden|submit|button)$/i.test(el.attribs.type ?? ''))
    if (!key) continue
    const action = httpUrl(node.attr('action') || url, url)
    if (!action || new URL(action).origin !== new URL(url).origin) continue
    const target = new URL(action)
    const method = (node.attr('method') || 'get').toLowerCase()
    if (!['get', 'post'].includes(method)) continue
    if (method === 'post' && !/search|sousuo|soso|so\.php/i.test(target.pathname + target.search)) continue
    const params = method === 'post' ? new URLSearchParams() : target.searchParams
    node.find('input[type=hidden][name]').slice(0, 20).each((_, el) => {
      const { name, value } = el.attribs
      if (/^(?:m|a|c|mid|type|tid|typeid|page|pg|mod|act|classid|show|tempid)$/i.test(name) && value) {
        params.set(name, value)
      }
    })
    params.set(key.attribs.name, wd)
    target.hash = ''
    return [target.href, method === 'post' ? params.toString() : undefined]
  }
}

function matchRows(site: Site, rows: string[], search: (name: string) => string, url: string, limit: number): Vod[] {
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

/** MacCMS 联想结果中顶层 url 是搜索模板，详情地址在每条结果内。 */
function jsonResults(site: Site, { html, url }: Page, rules: Rules, limit: number): Vod[] | undefined {
  if (!/^\s*[\[{]/.test(html)) return
  let json
  try { json = JSON.parse(html) } catch { return }
  if (!json || typeof json !== 'object') return
  if (String(json.code) === '999') throw new XbpqRuleError('XBPQ 站点未开放搜索建议接口')
  const rows = Array.isArray(json) ? json : json.list ?? json.data?.list ?? json.data
  if (!Array.isArray(rows)) return
  const out = new Map<string, Vod>()
  const prefix = searchField(rules, '链接前缀')
  const suffix = searchField(rules, '链接后缀')
  for (const row of rows.slice(0, 500)) {
    if (out.size >= limit) break
    if (!row || typeof row !== 'object') continue
    const name = plain(String(row.vod_name || row.name || row.title || ''))
    const id = row.vod_id ?? row.id
    const raw = row.vod_link || row.link || row.url || (prefix && id != null ? prefix + id + suffix : '')
    const link = typeof raw === 'string' && !/^\d+$/.test(raw) ? httpUrl(raw, url) : ''
    if (!name || !link || out.has(link)) continue
    out.set(link, {
      ...baseVod(site, link, name),
      vod_pic: httpUrl(String(row.vod_pic || row.pic || ''), url),
      vod_remarks: plain(String(row.vod_remarks || row.remarks || ''))
    })
  }
  if (rows.length && !out.size) throw new XbpqRuleError('XBPQ 搜索结果缺少可用的标题或详情链接')
  return [...out.values()]
}

/** 省略数组规则时，只提取影片详情卡片，不把导航、播放按钮或无关推荐当作搜索结果。 */
function detailCards(site: Site, { html, url }: Page, wd: string, limit: number): Vod[] {
  const $ = load(html)
  const out = new Map<string, Vod>()
  const keyword = wd.toLowerCase().replace(/\s+/g, '')
  for (const el of $('a[href]').slice(0, 1500).toArray()) {
    if (out.size >= limit) break
    const a = $(el)
    const link = httpUrl(el.attribs.href, url)
    if (!link || out.has(link)) continue
    const path = new URL(link).pathname
    if (/\/(?:vod)?(?:play|search|show|type)(?:[./_-]|$)/i.test(path)) continue
    const img = a.find('img').first()
    const card = a.closest('.module-search-item,.search-item,.search-result-item,.stui-vodlist__media li,.myui-vodlist__media li')
    const isDetail = /\/(?:vod\/detail|voddetail|detail|video|movie|vod|view|showinfo)[./_-]/i.test(path)
    if (!isDetail && !img.length && !a.attr('data-original') && !card.length) continue
    const name = plain(img.attr('alt') || a.attr('title') || a.text() || card.find('h3,h4').first().text())
    if (!name || name.length > 240 || /^(?:立即播放|播放|查看详情|详情)$/.test(name)) continue
    if (!card.length && !name.toLowerCase().replace(/\s+/g, '').includes(keyword)) continue
    const pic = img.attr('data-original') || img.attr('data-src') || a.attr('data-original') || img.attr('src')
    out.set(link, {
      ...baseVod(site, link, name),
      vod_pic: httpUrl(pic ?? '', url),
      vod_remarks: plain(card.find('.pic-text,.module-item-note,.module-item-text').first().text())
    })
  }
  return [...out.values()]
}

function searchResults(site: Site, rules: Rules, response: Page, wd: string, limit: number): Vod[] {
  const search = (name: string) => searchField(rules, name)
  const array = search('数组')
  const { html, url } = response
  const dedicated = get(rules, '搜索数组') || /(?:^|\|\|)搜索(?:--|–)/.test(get(rules, '数组'))
  // 有些站点对 JSON 也显式配置了字符串截取，专用规则应优先。
  if (dedicated && SEP.test(array)) {
    return matchRows(site, blocks(scope(html, search('二次截取')), array, 500), search, url, limit)
  }
  const json = jsonResults(site, response, rules, limit)
  if (json) return json
  const section = scope(html, search('二次截取'))
  if (array) {
    const rows = matchRows(site, blocks(section, array, 500), search, url, limit)
    if (rows.length) return rows
  }
  return detailCards(site, { html: section, url }, wd, limit)
}

export async function searchXbpq(site: Site, wd: string, limit: number, onAddress?: (url: string) => void): Promise<Vod[]> {
  const { rules, page, home, base } = await context(site)
  const template = get(rules, '搜索url', '搜索URL', '搜索地址')
  onAddress?.(displayAddress(home, template, base || undefined))
  const extract = (response: Page) => searchResults(site, rules, response, wd, limit)
  if (template) return extract(await page(...searchRequest(template, wd)))
  if (!home) throw new XbpqRuleError('XBPQ 无搜索地址，需提供主页url 或分类url 以查找搜索入口')

  const index = await page(home, undefined, '请求主页')
  const form = searchForm(index, wd)
  if (form) {
    const result = extract(await page(...form))
    if (result.length) return result
  }
  // 只补试一次同站点的 MacCMS 建议接口，与主页、表单、规则下载共用超时预算。
  const suggest = new URL('/index.php/ajax/suggest', index.url)
  suggest.search = new URLSearchParams({ mid: '1', wd, limit: '10' }).toString()
  try {
    const response = await page(suggest.href, undefined, '请求搜索建议')
    const list = jsonResults(site, response, rules, limit)
    if (list) return list
  } catch (error) {
    // 猜测的接口不可用，不代表已访问成功的站点离线。
    if (!form) throw new XbpqRuleError((error as Error).message)
  }
  if (form) return []
  throw new XbpqRuleError('XBPQ 未找到搜索表单或可用的搜索建议，请补充搜索url')
}

export async function detailXbpq(site: Site, id: string): Promise<VodDetail> {
  const { rules, page } = await context(site)
  const rule = (...keys: string[]) => get(rules, ...keys)
  const group = rule('播放数组')
  const list = rule('播放列表')
  if (!group && !list) throw new Error('XBPQ 缺少播放数组或播放列表')
  const { html, url } = await page(id, undefined, '请求详情页')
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

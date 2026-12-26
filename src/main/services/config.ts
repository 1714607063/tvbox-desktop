import type {
  ConfigSource,
  HeaderRule,
  HtmlRules,
  ParseItem,
  ParsedConfig,
  Site,
  SiteProtocol,
  SiteType
} from '@shared/types'
import { DEFAULT_REQUEST_TIMEOUT_SECONDS } from '@shared/settings'
import { normalizeLives } from './liveConfig'
import { loadSubscription } from './subscription'
import { normalizeHeader } from './http'
import { xbpqAddress } from './xbpq'

/**
 * 配置解析层：同时吃 TVBox 兼容方言与本项目简洁方言。
 * 设计原则是「只做覆盖不做新增语义」——扩展字段对安卓 TVBox 无副作用。
 */

const STRING_TYPE_MAP: Record<string, SiteType> = {
  cms: 3,
  maccms: 3,
  apple: 3,
  apples: 3,
  '苹果cms': 3,
  api: 4,
  json: 4,
  html: 1,
  web: 1,
  rule: 1,
  rules: 1,
  page: 1,
  spider: 0,
  jar: 0,
  aggregate: 0,
  xml: 5,
  t4: 6,
  js: 7,
  xbpq: 8,
  other: 2
}

/** 稳定短哈希，用于在没有 key 时生成站点标识 */
function shortHash(input: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(36)
}

function normalizeApi(raw: string): string {
  const api = (raw ?? '').trim()
  if (!api) return ''
  if (/^https?:\/\//i.test(api)) return api
  if (api.startsWith('//')) return 'https:' + api
  if (/^csp_|^[a-z][\w+.-]*:\/\//i.test(api)) return api
  if (/^[^/]+\.(?:m?js|py|jar|dex)(?:[?#;]|$)/i.test(api)) return api
  // 形如 cms1.example.com/api.php/provide/vod/ 的裸域名
  if (/^[\w.-]+\.[a-z]{2,}/i.test(api)) return `https://${api}`
  return api
}

const PROTOCOLS: Record<SiteType, SiteProtocol> = {
  0: 'spider', 1: 'html', 2: 'unknown', 3: 'cms', 4: 'cms', 5: 'xml', 6: 't4', 7: 'js', 8: 'xbpq'
}

/** 安卓与早期桌面配置数字冲突，先识别插件入口和显式方言，再处理通用 HTTP 接口。 */
function normalizeType(raw: unknown, api: string, rules: HtmlRules | undefined, desktop: boolean): SiteType {
  const key = String(raw ?? '').trim().toLowerCase()
  if (/^csp_XBPQ$/i.test(api)) return 8
  const path = api.split(/[?#;]/, 1)[0]
  if (/^csp_|^spider:|\.(?:py|jar|dex)$/i.test(path)) return 0
  if (/\.m?js$/i.test(path)) return 7
  if (Object.hasOwn(STRING_TYPE_MAP, key)) return STRING_TYPE_MAP[key]
  if (key && !/^[0-4]$/.test(key)) return 2
  if (key && desktop) return Number(key) as SiteType
  if (rules?.list || rules?.search) return 1
  if (key === '0') return 5
  if (key === '1') return 4
  if (key === '2') return 2
  if (key === '4') return /provide\/vod/i.test(api) ? 4 : 6
  if (/provide\/vod|api\.php|\/vod\/|\{(?:wd|ac|ids)\}/i.test(api)) return 3
  if (key === '3') return /^https?:\/\//i.test(api) ? 3 : 0
  return api ? 4 : 2
}

function flag(raw: unknown, fallback = false): boolean {
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'boolean') return raw
  const n = Number(raw)
  if (!Number.isNaN(n)) return n !== 0
  const s = String(raw).toLowerCase()
  return s === 'true' || s === 'yes' || s === '1'
}

function normalizeRules(raw: unknown): HtmlRules | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = r[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
    return undefined
  }
  const rules: HtmlRules = {
    list: pick('list', 'vodList', 'listRule'),
    name: pick('name', 'vodName', 'title'),
    link: pick('link', 'vodLink', 'href'),
    pic: pick('pic', 'vodPic', 'image'),
    remarks: pick('remarks', 'vodRemarks', 'note'),
    search: pick('search', 'searchUrl'),
    detailName: pick('detailName'),
    detailContent: pick('detailContent', 'content'),
    playList: pick('playList', 'playFrom'),
    playItem: pick('playItem', 'playUrl')
  }
  const cleaned = Object.fromEntries(
    Object.entries(rules).filter(([, v]) => typeof v === 'string' && v)
  ) as HtmlRules
  return Object.keys(cleaned).length ? cleaned : undefined
}

export interface SiteNormalizeContext {
  sourceId: string
  sourceName: string
  desktop?: boolean
  kind?: 'url' | 'file'
  allowJs?: boolean
  t4Endpoints?: Record<string, string>
  spider?: string
  defaults?: { timeout?: number; header?: Record<string, string> }
}

export function normalizeSite(input: unknown, ctx: SiteNormalizeContext): Site | null {
  if (!input || typeof input !== 'object') return null
  const raw = input as Record<string, any>
  const name = String(raw.name ?? raw.title ?? '').trim()
  const api = normalizeApi(String(raw.api ?? raw.url ?? raw.ext?.api ?? ''))
  if (!name && !api) return null

  const rules = normalizeRules(raw.rules ?? raw.ext?.rules)
  const type = normalizeType(raw.type, api, rules, ctx.desktop === true || raw.desktopFormat === true)
  const key = String(raw.key ?? raw.id ?? '').trim() || `csp_${shortHash(`${name}|${api}`)}`

  const site: Site = {
    key,
    name: name || key,
    type,
    protocol: PROTOCOLS[type],
    playUrl: typeof raw.playUrl === 'string' ? raw.playUrl.trim() : undefined,
    api,
    ext: typeof raw.ext === 'string' ? raw.ext : raw.ext ? JSON.stringify(raw.ext) : undefined,
    jar: typeof raw.jar === 'string' ? raw.jar : type === 0 ? ctx.spider : undefined,
    searchable: flag(raw.searchable, true),
    quickSearch: flag(raw.quickSearch, flag(raw.searchable, true)),
    filterable: flag(raw.filterable, type >= 3 && type <= 7),
    playerType: Number.isFinite(Number(raw.playerType)) ? Number(raw.playerType) : 1,
    categories: Array.isArray(raw.categories) ? raw.categories.map(String) : undefined,
    style:
      raw.style && typeof raw.style === 'object'
        ? { type: raw.style.type, ratio: Number(raw.style.ratio) || undefined }
        : undefined,
    header: {
      ...(ctx.defaults?.header ?? {}),
      ...normalizeHeader(raw.header ?? raw.headers),
      ...normalizeHeader({ ua: raw.ua || undefined })
    },
    timeout: Number(raw.timeout) || ctx.defaults?.timeout,
    sourceId: ctx.sourceId,
    sourceName: ctx.sourceName,
    enabled: flag(raw.enabled, true),
    rules
  }
  if (!Object.keys(site.header ?? {}).length) delete site.header

  // 本地绑定只替换插件站。避免把原订阅中的插件参数、凭据转给另一个服务。
  const endpoint = ctx.t4Endpoints?.[key]
  if (type === 0 && typeof endpoint === 'string' && /^https?:\/\//i.test(endpoint)) {
    return {
      ...site, api: endpoint, protocol: 't4', type: 6, linkedT4: true,
      header: undefined, ext: undefined, jar: undefined, playUrl: undefined
    }
  }
  // 桌面端不支持的能力，显式标注原因，UI 上灰显而不是静默丢弃
  if (type === 0) {
    site.unsupported = /\.py(?:[?#;]|$)/i.test(api)
      ? '此站点需要 Python Spider，桌面端暂不支持'
      : '此站点依赖安卓 Spider（JAR / DEX），需要提供兼容的 HTTP 或 T4 接口'
  } else if (type === 2) {
    site.unsupported = '暂不支持此站点类型或规则格式'
  } else if (type === 8) {
    const ext = site.ext?.trim() ?? ''
    if (!/^(?:https?:\/\/|\{)/i.test(ext)) site.unsupported = 'XBPQ 需要内嵌规则或 HTTP(S) 规则地址'
    else site.displayUrl = xbpqAddress(ext)
  } else if (!/^https?:\/\//i.test(site.api) &&
    !(type === 7 && ctx.kind === 'file' && raw.localScript === true && /^file:\/\/\//i.test(site.api))) {
    site.unsupported = '此站点缺少可请求的 HTTP(S) 地址，或依赖本地资源'
  } else if (type === 7 && !ctx.allowJs) {
    site.unsupported = 'JS 默认关闭。信任此订阅时，可在设置里选择「允许 JS」'
  } else if (type === 1 && !rules?.list) {
    site.unsupported = '网页站点缺少列表选择器 rules.list'
  }
  if (site.unsupported) {
    site.searchable = false
    site.quickSearch = false
  }
  return site
}

function normalizeParses(raw: unknown): ParseItem[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item): ParseItem | null => {
      if (!item || typeof item !== 'object') return null
      const p = item as Record<string, any>
      const url = String(p.url ?? '').trim()
      if (!url) return null
      let ext = p.ext
      if (typeof ext === 'string' && ext.trim().startsWith('{')) {
        try { ext = JSON.parse(ext) } catch { /* 保留原始插件参数 */ }
      }
      return {
        name: String(p.name ?? '未命名解析'),
        type: Number.isFinite(Number(p.type)) ? Number(p.type) : 1,
        url,
        ext: ext ?? (p.header || p.flag ? { header: p.header, flag: p.flag } : undefined)
      }
    })
    .filter((x): x is ParseItem => x !== null)
}

function normalizeHeaderRules(raw: unknown): HeaderRule[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((h) => {
    if (!h || typeof h !== 'object') return []
    const host = h.host ?? h.hosts
    const header = normalizeHeader(h.header ?? h.headers)
    if (!Object.keys(header).length) return []
    return (Array.isArray(host) ? host : [host])
      .filter((item): item is string => typeof item === 'string' && !!item.trim())
      .map((item) => ({ host: item.trim(), header }))
  })
}

/** 把任意一份配置 JSON 归一化成内部结构 */
export function parseConfig(rawInput: unknown, ctx: SiteNormalizeContext): ParsedConfig {
  const raw = (rawInput ?? {}) as Record<string, any>
  const ext = (raw.tvboxDesktop ?? {}) as Record<string, any>
  const settings = (raw.settings ?? {}) as Record<string, any>

  const defaults = {
    timeout: Number(ext.timeout ?? settings.timeout ?? ctx.defaults?.timeout) || undefined,
    header: {
      ...(ctx.defaults?.header ?? {}),
      ...normalizeHeader(raw.header)
    }
  }

  const sitesRaw = Array.isArray(raw.sites) ? raw.sites : []
  const seen = new Set<string>()
  const sites: Site[] = []
  for (const item of sitesRaw) {
    const site = normalizeSite(item, {
      ...ctx, defaults,
      desktop: String(raw.format ?? '').startsWith('tvbox-desktop/'),
      spider: typeof raw.spider === 'string' ? raw.spider : undefined
    })
    if (!site) continue
    if (seen.has(site.key)) continue
    seen.add(site.key)
    sites.push(site)
  }

  return {
    name: String(raw.name ?? ext.name ?? ctx.sourceName ?? '未命名配置'),
    notice: raw.notice ? String(raw.notice) : undefined,
    sites,
    parses: normalizeParses(raw.parses),
    lives: normalizeLives(raw.lives, { allowLocal: ctx.kind === 'file' }),
    flags: Array.isArray(raw.flags) ? raw.flags.map(String) : [],
    headers: normalizeHeaderRules(raw.headers ?? settings.headers),
    theme: (raw.theme ?? ext.theme) as ParsedConfig['theme'],
    externalPlayer: (raw.externalPlayer ?? ext.externalPlayer) as ParsedConfig['externalPlayer'],
    home: Array.isArray((raw.home ?? ext.home)?.sections) ? raw.home ?? ext.home : undefined,
    raw: rawInput
  }
}

/** 拉取（或读取本地）一份配置源，返回归一化结果 */
export async function loadConfigSource(
  source: Pick<ConfigSource, 'id' | 'name' | 'url' | 'kind' | 'allowJs' | 't4Endpoints'>,
  timeout = DEFAULT_REQUEST_TIMEOUT_SECONDS
): Promise<ParsedConfig> {
  const json = await loadSubscription(source.url, source.kind, timeout)
  return parseConfig(json, {
    sourceId: source.id, sourceName: source.name, kind: source.kind, allowJs: source.allowJs,
    t4Endpoints: source.t4Endpoints
  })
}

import { randomUUID } from 'node:crypto'
import type { ConfigSource, ParsedConfig } from '@shared/types'
import { parseConfig, loadConfigSource } from './config'
import { getSettings } from './settings'
import { readStore, writeStore } from './store'

const NAME = 'sources'

/** 已解析配置的内存缓存：sourceId -> ParsedConfig */
const parsedCache = new Map<string, ParsedConfig>()
let hydrated = false

export async function listSources(): Promise<ConfigSource[]> {
  const list = await readStore<ConfigSource[]>(NAME, [])
  return Array.isArray(list) ? list : []
}

async function saveSources(list: ConfigSource[]): Promise<void> {
  writeStore(NAME, list)
}

function restore(source: ConfigSource): ParsedConfig {
  return parseConfig(source.raw, {
    sourceId: source.id, sourceName: source.name, kind: source.kind, allowJs: source.allowJs,
    t4Endpoints: source.t4Endpoints
  })
}

function counts(parsed: ParsedConfig) {
  return {
    siteCount: parsed.sites.length,
    supportedCount: parsed.sites.filter((site) => !site.unsupported).length,
    jsCount: parsed.sites.filter((site) => site.protocol === 'js').length,
    liveCount: parsed.lives.length,
    parseCount: parsed.parses.length
  }
}

/** 启动时用上次成功的原始配置回填缓存，做到「首屏不等网络」 */
export async function hydrate(): Promise<void> {
  if (hydrated) return
  hydrated = true
  const list = await listSources()
  for (const source of list) {
    if (!source.enabled || !source.raw) continue
    try {
      const parsed = restore(source)
      parsedCache.set(source.id, parsed)
      Object.assign(source, counts(parsed))
    } catch (err) {
      console.warn(`[sources] 回填 ${source.name} 失败`, err)
    }
  }
}

export function getParsed(sourceId: string): ParsedConfig | undefined {
  return parsedCache.get(sourceId)
}

export async function addSource(input: {
  name?: string
  url: string
  kind?: 'url' | 'file'
}): Promise<ConfigSource> {
  const url = input.url.trim()
  if (!url) throw new Error('地址不能为空')
  const kind = input.kind ?? (/^https?:\/\//i.test(url) ? 'url' : 'file')
  const list = await listSources()
  if (list.some((s) => s.url === url)) throw new Error('该配置源已存在')

  const source: ConfigSource = {
    id: randomUUID(),
    name: (input.name || '').trim() || guessName(url, kind),
    url,
    kind,
    enabled: true,
    lastSync: 0,
    siteCount: 0,
    liveCount: 0,
    parseCount: 0
  }
  list.push(source)
  await saveSources(list)
  return source
}

function guessName(url: string, kind: 'url' | 'file'): string {
  if (kind === 'file') {
    const base = url.split(/[\\/]/).pop() ?? '本地配置'
    return base.replace(/\.json$/i, '')
  }
  try {
    return new URL(url).hostname
  } catch {
    return '远程配置'
  }
}

export async function updateSource(
  id: string,
  patch: Partial<Pick<ConfigSource, 'name' | 'url' | 'enabled' | 'allowJs' | 't4Endpoints'>>
): Promise<ConfigSource> {
  const list = await listSources()
  const idx = list.findIndex((s) => s.id === id)
  if (idx < 0) throw new Error('配置源不存在')
  const next: ConfigSource = { ...list[idx], ...patch }
  if (patch.t4Endpoints) {
    for (const value of Object.values(patch.t4Endpoints)) {
      const url = URL.parse(value)
      if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) {
        throw new Error('请填写不含账号密码的 HTTP(S) 接口地址')
      }
    }
  }
  if (patch.url !== undefined && patch.url.trim() !== list[idx].url) {
    next.url = patch.url.trim()
    if (!next.url) throw new Error('地址不能为空')
    next.kind = /^https?:\/\//i.test(next.url) ? 'url' : 'file'
    // 授权只针对当前地址，不让新地址继承原订阅的脚本权限。
    Object.assign(next, { allowJs: false, t4Endpoints: undefined, raw: undefined, lastSync: 0, siteCount: 0,
      jsCount: 0, supportedCount: 0, liveCount: 0, parseCount: 0, error: undefined, notice: undefined })
  }
  if (next.enabled && next.raw) {
    const parsed = restore(next)
    parsedCache.set(id, parsed)
    Object.assign(next, counts(parsed))
  } else parsedCache.delete(id)
  list[idx] = next
  await saveSources(list)
  return next
}

export async function removeSource(id: string): Promise<void> {
  const list = await listSources()
  await saveSources(list.filter((s) => s.id !== id))
  parsedCache.delete(id)
}

export async function syncSource(id: string): Promise<ConfigSource> {
  const list = await listSources()
  const idx = list.findIndex((s) => s.id === id)
  if (idx < 0) throw new Error('配置源不存在')
  const source = list[idx]
  const settings = await getSettings()

  const result = await loadConfigSource(source, settings.timeout)
    .then((parsed) => ({ parsed, error: undefined }))
    .catch((err: Error) => ({ parsed: undefined, error: err.message }))
  // 同步期间可能修改了授权、订阅地址或删除了订阅，合并到最新状态。
  const current = await listSources()
  const currentIndex = current.findIndex((s) => s.id === id)
  if (currentIndex < 0) throw new Error('配置源已删除')
  const next = { ...current[currentIndex] }
  if (next.url !== source.url) return next
  next.error = result.error
  if (result.parsed) {
    next.raw = result.parsed.raw
    const parsed = next.allowJs === source.allowJs && next.t4Endpoints === source.t4Endpoints
      ? result.parsed : restore(next)
    if (next.enabled) parsedCache.set(id, parsed)
    next.lastSync = Date.now()
    next.name = next.name || parsed.name
    next.notice = parsed.notice
    Object.assign(next, counts(parsed))
  }
  current[currentIndex] = next
  await saveSources(current)
  return next
}

export async function syncAll(onlyEnabled = true): Promise<ConfigSource[]> {
  const list = await listSources()
  const targets = list.filter((s) => (onlyEnabled ? s.enabled : true))
  const results: ConfigSource[] = []
  // 顺序同步即可：站点数量有限，避免同时打太多源触发风控
  for (const source of targets) {
    results.push(await syncSource(source.id))
  }
  return results
}

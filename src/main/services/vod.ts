import type { Site } from '@shared/types'
import { buildCmsUrl, buildT4PlayUrl, parseCmsResponse, type CmsQuery } from './cms'
import { fetchText, matchHeaderRules } from './http'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'
import { runSpider } from './spider'

export function hasCatalog(site: Site): boolean {
  return !site.unsupported && ['cms', 'xml', 't4', 'js'].includes(site.protocol)
}

export async function resolveHeader(site: Site, url: string): Promise<Record<string, string>> {
  const rules = (await listSources())
    .filter((s) => s.enabled)
    .flatMap((s) => getParsed(s.id)?.headers ?? [])
  return {
    'User-Agent': (await getSettings()).userAgent,
    ...matchHeaderRules(url, rules),
    ...site.header
  }
}

async function fetchPayload(site: Site, url: string): Promise<Record<string, unknown>> {
  const header = await resolveHeader(site, url)
  const timeout = site.timeout ?? (await getSettings()).timeout
  return parseCmsResponse(await fetchText(url, { header, timeout, maxBytes: 16 * 1024 * 1024 }))
}

/** 首页、分类、详情、搜索、站点测试共用协议分发，避免其中某一路仍按旧编号处理。 */
export async function requestVod(site: Site, query: CmsQuery): Promise<Record<string, unknown>> {
  if (!hasCatalog(site)) throw new Error(site.unsupported ?? '站点没有点播接口')
  if (site.protocol !== 'js') return fetchPayload(site, buildCmsUrl(site, query))
  if (query.wd !== undefined) return runSpider(site, 'search', [query.wd, false, query.pg ?? 1])
  if (query.ids !== undefined) return runSpider(site, 'detail', [String(query.ids)])
  if (query.t !== undefined) return runSpider(site, 'category', [String(query.t), query.pg ?? 1, true, query.filters ?? {}])
  return runSpider(site, query.ac === 'list' ? 'home' : 'homeVod', [])
}

export async function requestPlayer(site: Site, flag: string, id: string): Promise<Record<string, unknown>> {
  if (site.unsupported) throw new Error(site.unsupported)
  if (site.protocol === 'js') {
    return runSpider(site, 'play', [flag, id, getParsed(site.sourceId)?.flags ?? []])
  }
  return fetchPayload(site, buildT4PlayUrl(site, flag, id))
}

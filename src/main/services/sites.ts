import { createHash } from 'node:crypto'
import * as cheerio from 'cheerio'
import type { Site, SiteTestStats, TestResult } from '@shared/types'
import { asArray, isCmsOk } from './cms'
import { hasCatalog, requestVod, resolveHeader } from './vod'
import { searchXbpq, XbpqRuleError } from './xbpq'
import { fetchText } from './http'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'
import { readStore, writeStore } from './store'

const NAME = 'sites'

interface TestHistory {
  // 旧版只保存了一次耗时，没有对应的测试时间。
  samples: Array<{ at: number | null; ms: number; ok: boolean }>
  successes: number
  totalMs: number
}

export interface SiteOverride {
  enabled?: boolean
  order?: number
  health?: number
  testHistory?: Record<string, TestHistory>
  header?: Record<string, string>
  timeout?: number
  name?: string
}

type OverrideMap = Record<string, SiteOverride>

// 同名站点换订阅或接口后分别统计，不把可能带凭据的接口地址写进记录。
function historyKey(site: Site): string {
  const endpoint = [site.sourceId, site.protocol, site.api, site.ext, site.rules?.search]
  return createHash('sha256').update(JSON.stringify(endpoint)).digest('hex')
}

function legacyHistory(health?: number): TestHistory {
  if (health !== undefined && health >= 0) {
    return { samples: [{ at: null, ms: health, ok: true }], successes: 1, totalMs: health }
  }
  return { samples: [], successes: 0, totalMs: 0 }
}

function summarize(history: TestHistory): SiteTestStats {
  const { samples, successes, totalMs } = history
  return { attempts: samples.length, successes, averageMs: successes ? totalMs / successes : undefined }
}

async function readOverrides(): Promise<OverrideMap> {
  const data = await readStore<OverrideMap>(NAME, {})
  return data && typeof data === 'object' ? data : {}
}

async function writeOverrides(map: OverrideMap): Promise<void> {
  writeStore(NAME, map)
}

/**
 * 汇总所有启用配置源的站点。
 * 去重规则：同名 key 以「配置源列表顺序在前」的为准（后面的源不覆盖前面的）。
 */
export async function getSites(): Promise<Site[]> {
  const sources = await listSources()
  const overrides = await readOverrides()
  const seen = new Set<string>()
  const out: Site[] = []

  for (const source of sources) {
    if (!source.enabled) continue
    const parsed = getParsed(source.id)
    if (!parsed) continue
    for (const site of parsed.sites) {
      if (seen.has(site.key)) continue
      seen.add(site.key)
      const ov = overrides[site.key]
      const merged: Site = { ...site }
      if (ov) {
        if (ov.enabled !== undefined) merged.enabled = ov.enabled
        if (ov.name) merged.name = ov.name
        if (ov.timeout) merged.timeout = ov.timeout
        if (ov.header) merged.header = { ...merged.header, ...ov.header }
        const history = ov.testHistory?.[historyKey(site)]
        if (history) {
          const last = history.samples.at(-1)
          merged.health = last?.ok ? last.ms : -1
          merged.testStats = summarize(history)
        } else if (!ov.testHistory && ov.health !== undefined) {
          merged.health = ov.health
          if (ov.health >= 0) merged.testStats = summarize(legacyHistory(ov.health))
        }
      }
      out.push(merged)
    }
  }

  out.sort((a, b) => {
    const oa = overrides[a.key]?.order ?? Number.MAX_SAFE_INTEGER
    const ob = overrides[b.key]?.order ?? Number.MAX_SAFE_INTEGER
    if (oa !== ob) return oa - ob
    return a.name.localeCompare(b.name, 'zh-Hans-CN')
  })
  return out
}

export async function getSite(key: string): Promise<Site | undefined> {
  return (await getSites()).find((s) => s.key === key)
}

export async function setSiteEnabled(key: string, enabled: boolean): Promise<void> {
  const map = await readOverrides()
  map[key] = { ...(map[key] ?? {}), enabled }
  await writeOverrides(map)
}

export async function setSitesEnabled(keys: string[], enabled: boolean): Promise<void> {
  const map = await readOverrides()
  for (const key of keys) map[key] = { ...(map[key] ?? {}), enabled }
  await writeOverrides(map)
}

export async function setSiteOrder(key: string, order: number): Promise<void> {
  const map = await readOverrides()
  map[key] = { ...(map[key] ?? {}), order }
  await writeOverrides(map)
}

/** 连通性测试：发一次最小请求，能解析出结果就算通 */
export async function testSite(key: string): Promise<TestResult> {
  const site = await getSite(key)
  if (!site) return { ok: false, ms: 0, message: '站点不存在' }
  if (site.protocol === 'xbpq' && (site.unsupported || site.searchable === false)) {
    return { ok: false, inconclusive: true, ms: 0, message: site.unsupported || '此站点已关闭搜索，无法通过搜索测试' }
  }
  if (site.unsupported) return { ok: false, ms: 0, message: site.unsupported }
  const source = getParsed(site.sourceId)
  const result = await probeSite(site)
  // 同一个 key 可能已换成新的接口，旧测试不能覆盖新配置。
  if (source !== getParsed(site.sourceId)) throw new Error('站点配置已更新，请重新测试')
  if (result.inconclusive) return result
  const testStats = await saveHealth(site, result)
  return { ...result, testStats }
}

async function probeSite(site: Site): Promise<TestResult> {
  if (!site.api && site.protocol !== 'xbpq') return { ok: false, ms: 0, message: '站点未配置接口地址' }

  const settings = await getSettings()
  const timeout = site.timeout ?? settings.timeout
  const start = Date.now()

  try {
    if (hasCatalog(site)) {
      const payload = await requestVod(site, { ac: 'detail', pg: 1 })
      if (!isCmsOk(payload)) {
        return { ok: false, ms: Date.now() - start, message: `接口返回异常：${(payload as any).msg ?? 'code 非成功'}` }
      }
      const list = asArray<Record<string, unknown>>(payload.list)
      const count = list.length || asArray(payload.class).length
      if (!count) return { ok: false, ms: Date.now() - start, message: '接口连通但未返回数据' }
      const sample = String(list[0]?.vod_name ?? '')
      return { ok: true, ms: Date.now() - start, message: list.length ? `正常，返回 ${count} 条` : `正常，返回 ${count} 个分类`, sample }
    }

    if (site.protocol === 'xbpq') {
      const rows = await searchXbpq(site, '测试', 1)
      const ms = Date.now() - start
      if (!rows.length) return { ok: false, inconclusive: true, ms, message: '搜索「测试」未匹配到结果' }
      return { ok: true, ms, message: '搜索规则可用', sample: rows[0].vod_name }
    }
    if (site.protocol === 'html') {
      // 网页规则站：请求搜索地址，再用 rules.list 选择器验证页面结构是否还认得出来。
      // 注意 rules.list 是 CSS 选择器而不是 URL，不能拿它去发请求。
      const selector = site.rules?.list?.trim()
      const template = (site.rules?.search || site.api).trim()
      const target = template.replace(/\{(wd|kw|key|keyword)\}/gi, encodeURIComponent('测试'))
      if (!/^https?:\/\//i.test(target)) {
        return { ok: false, ms: 0, message: '网页规则站需要一个 http(s) 地址，当前地址不可请求' }
      }
      const header = await resolveHeader(site, target)
      const text = await fetchText(target, { header, timeout })
      const len = text.length
      if (len < 50) return { ok: false, ms: Date.now() - start, message: '页面内容过短，可能被拦截' }
      if (selector) {
        const count = cheerio.load(text)(selector).length
        if (!count) {
          return {
            ok: false,
            ms: Date.now() - start,
            message: `页面可访问，但列表选择器「${selector}」没有匹配到节点，规则可能已失效`
          }
        }
        return { ok: true, ms: Date.now() - start, message: `正常，匹配到 ${count} 个列表节点` }
      }
      return { ok: true, ms: Date.now() - start, message: `正常，页面 ${len} 字节` }
    }

    return { ok: false, ms: 0, message: site.unsupported ?? '该类型暂不支持测试' }
  } catch (err) {
    if (site.protocol === 'xbpq' && err instanceof XbpqRuleError) {
      return { ok: false, inconclusive: true, ms: Date.now() - start, message: err.message }
    }
    return { ok: false, ms: Date.now() - start, message: (err as Error).message }
  }
}

async function saveHealth(site: Site, result: TestResult): Promise<SiteTestStats> {
  const map = await readOverrides()
  const ov = map[site.key] ?? {}
  const key = historyKey(site)
  const history = ov.testHistory?.[key] ?? legacyHistory(ov.testHistory ? undefined : ov.health)
  // 逐次记录，失败也保留实际等待时间。只累计成功耗时，避免查询列表时重扫所有记录。
  history.samples.push({ at: Date.now(), ms: result.ms, ok: result.ok })
  if (result.ok) {
    history.successes++
    history.totalMs += result.ms
  }
  map[site.key] = {
    ...ov,
    health: result.ok ? result.ms : -1,
    testHistory: { ...ov.testHistory, [key]: history }
  }
  await writeOverrides(map)
  return summarize(history)
}

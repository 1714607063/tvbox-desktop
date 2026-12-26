import type { HomeSection, Site, SiteSortMode, Vod } from '@shared/types'
import { speedRank } from '@shared/siteSpeed'
import { bucketOf, flatBucketOf, loadSiteLeaves, subOf } from './category'
import { asArray, isCmsOk } from './cms'
import { hasCatalog, requestVod } from './vod'
import { cmsItemToVod } from './search'
import { getSettings } from './settings'
import { getSites } from './sites'
import { getParsed, listSources } from './sources'

const LIMIT = 24
const TTL = 10 * 60 * 1000
const ERROR_TTL = 60 * 1000

interface Plan {
  key: string
  title: string
  origin: 'config' | 'default'
  original?: Site
  typeId?: string
  candidates: Site[]
}

/** 原站只用于识别站内分类编号和同速时的优先级。 */
function matchSite(sites: Site[], ref: string): Site | undefined {
  if (!ref) return undefined
  const lower = ref.toLowerCase()
  return (
    sites.find((s) => s.key === ref) ??
    sites.find((s) => s.name === ref) ??
    sites.find((s) => s.key.toLowerCase() === lower || s.name.toLowerCase() === lower) ??
    sites.find((s) => s.name.includes(ref) || ref.includes(s.name))
  )
}

async function buildPlan(mode: SiteSortMode): Promise<Plan[]> {
  const [sites, sources] = await Promise.all([getSites(), listSources()])
  const enabled = sites.filter((s) => s.enabled && hasCatalog(s))
  const plans: Plan[] = []
  let hasConfiguredSections = false
  for (const source of sources) {
    if (!source.enabled) continue
    const sections = getParsed(source.id)?.home?.sections ?? []
    for (const [index, raw] of sections.entries()) {
      const title = String(raw?.title ?? '').trim()
      const ref = String(raw?.site ?? '').trim()
      if (!title && !ref) continue
      hasConfiguredSections = true
      const typeId = String(raw?.typeId ?? '').trim() || undefined
      // 旧版内置订阅已写入本地文件和同步缓存，构建请求前跳过退役的栏目。
      if (title === '电影 · 最近更新' && ref === 'dyttzy' && !typeId) continue
      const original = matchSite(sites, ref)
      const candidates = [...enabled].sort((a, b) =>
        speedRank(a, mode) - speedRank(b, mode) || Number(b === original) - Number(a === original)
      )
      plans.push({
        // 栏目身份与实际供片站点分开，多个栏目命中同一站也不会互相覆盖。
        key: `config:${source.id}:${index}`,
        title: title || `${original?.name ?? ref} · ${typeId ?? '最近更新'}`,
        origin: 'config', original, typeId, candidates
      })
    }
  }

  // 没配置栏目时仍按每站一行展示，避免把所有站点的「最近更新」变成同一份。
  if (!hasConfiguredSections) {
    for (const site of enabled) {
      plans.push({
        key: `${site.key}::latest`, title: `${site.name} · 最近更新`,
        origin: 'default', original: site, candidates: [site]
      })
    }
  }
  return plans
}

type Entry = { vod: Vod; typeId: string }

async function fetchPage(site: Site, typeId?: string): Promise<Entry[]> {
  const payload = await requestVod(site, { ac: 'detail', pg: 1, t: typeId })
  if (!isCmsOk(payload)) throw new Error(String(payload?.msg || '接口返回异常'))
  const entries: Entry[] = []
  for (const raw of asArray<Record<string, unknown>>(payload.list)) {
    if (!raw || typeof raw !== 'object') continue
    const vod = cmsItemToVod(raw, site)
    if (!vod.vod_id || !vod.vod_name?.trim()) continue
    entries.push({ vod, typeId: String(raw.type_id ?? '') })
  }
  return entries
}

/** 同一轮刷新共享目录和首页请求。只有实际轮到某站时才创建请求。 */
function createLoader(version: number) {
  const catalogs = new Map<string, ReturnType<typeof loadSiteLeaves>>()
  const pages = new Map<string, Promise<Entry[]>>()
  function leaves(site: Site) {
    if (!catalogs.has(site.key)) catalogs.set(site.key, loadSiteLeaves(site))
    return catalogs.get(site.key)!
  }
  function page(site: Site, typeId?: string): Promise<Entry[]> {
    if (version !== cacheVersion) return Promise.resolve([])
    const key = JSON.stringify([site.key, typeId])
    if (!pages.has(key)) pages.set(key, fetchPage(site, typeId))
    return pages.get(key)!
  }

  async function trySite(plan: Plan, site: Site): Promise<Entry[]> {
    const [group, label] = plan.title.split(/\s*·\s*/, 2)
    const bucket = plan.origin === 'config' && label ? bucketOf(group) : null
    if (!bucket) return page(site, plan.typeId)

    if (plan.typeId) {
      if (site === plan.original) return page(site, plan.typeId)
      // 各站点的 typeId 不通用，换源后按栏目名匹配该站自己的叶子分类。
      const sub = subOf(bucket, label)
      const classes = await leaves(site)
      // 部分采集接口只支持按编号查询，不提供目录。此时沿用原编号并排除明显错类的结果。
      if (!classes.length) {
        const items = await page(site, plan.typeId)
        return items.filter(({ vod }) => {
          const name = vod.type_name
          if (!name) return true
          const group = flatBucketOf(name)
          return (!group || group === bucket) && subOf(bucket, name) === sub
        })
      }
      for (const leaf of classes) {
        if (leaf.bucket !== bucket || leaf.sub !== sub) continue
        const items = await page(site, leaf.id)
        if (items.length) return items
      }
      return []
    }

    if (label !== '最近更新') return page(site)
    // 同站的电影、综艺共用最近更新页，按分类过滤，避免两个栏目展示相同内容。
    const latest = await page(site)
    if (!latest.length || version !== cacheVersion) return []
    // 影片本身标明了类型就能直接使用，无需另查目录。无分类信息的源保留原始更新页。
    const typed = latest.filter(({ vod }) => flatBucketOf(vod.type_name ?? '') === bucket)
    if (typed.length) return typed
    if (latest.every(({ typeId, vod }) => !typeId && !vod.type_name)) return latest
    const classes = await leaves(site)
    const byId = new Map(classes.map((leaf) => [leaf.id, leaf.bucket]))
    const matching = latest.filter(({ typeId }) => byId.get(typeId) === bucket)
    if (matching.length) return matching
    // 最近更新页里没有该类影片时，仅尝试本站一个相符的分类页。
    const first = classes.find((leaf) => leaf.bucket === bucket)
    return first ? page(site, first.id) : []
  }

  return async (plan: Plan): Promise<HomeSection> => {
    const { key, title, origin } = plan
    let error = '没有已启用且支持首页的影视源'
    for (const site of plan.candidates) {
      if (version !== cacheVersion) break
      try {
        const entries = await trySite(plan, site)
        if (entries.length) {
          return {
            key, title, origin, siteKey: site.key, siteName: site.name,
            items: entries.slice(0, LIMIT).map((entry) => entry.vod)
          }
        }
        error = '没有找到该栏目的影片'
      } catch (err) {
        error = (err as Error).message || '加载失败'
      }
    }
    return { key, title, origin, items: [], error }
  }
}

let cache: { sig: string; at: number; sections: HomeSection[] } | null = null
let cacheVersion = 0

/** 栏目之间允许并发，每个栏目内部逐站串行尝试，拿到有效内容立即停止。 */
export async function listHomeSections(force = false): Promise<HomeSection[]> {
  const version = cacheVersion
  const settings = await getSettings()
  const plans = await buildPlan(settings.siteSort)
  const sig = JSON.stringify(plans.map((p) => [
    p.key, p.title, p.original?.key, p.typeId, p.candidates.map((site) => site.key)
  ]))
  if (!force && cache && cache.sig === sig) {
    const limit = cache.sections.some((s) => s.error) ? ERROR_TTL : TTL
    if (Date.now() - cache.at < limit) return cache.sections
  }

  const loadSection = createLoader(version)
  const concurrency = Math.max(1, Math.min(32, settings.concurrency ?? 8))
  const sections: HomeSection[] = []
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (version === cacheVersion && cursor < plans.length) {
      const index = cursor++
      sections[index] = await loadSection(plans[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, plans.length) }, worker))
  if (version !== cacheVersion) return []
  cache = { sig, at: Date.now(), sections }
  return sections
}

export function clearHomeCache(): void {
  cacheVersion++
  cache = null
}

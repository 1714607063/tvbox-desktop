import type { Site, SiteSortMode } from './types'

// 按原始耗时排序，展示时才舍入。没有可比较成绩时，未测排在失败之前。
// 「原始顺序」只控制列表展示，首页仍按最近一次耗时选择站点。
export function speedRank(site: Site, mode: SiteSortMode = 'speed'): number {
  const ms = mode === 'average' ? site.testStats?.averageMs ?? site.health : site.health
  if (ms === undefined) return Number.MAX_SAFE_INTEGER - 1
  return ms < 0 ? Number.MAX_SAFE_INTEGER : ms
}

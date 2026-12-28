import { randomUUID } from 'node:crypto'
import {
  DANMU_PLATFORMS, type DanmuCandidate, type DanmuItem, type DanmuOnlineTrack, type DanmuQuery, type DanmuSearchResult
} from '@shared/danmu'
import { mergeDanmu, rankDanmu } from '@shared/danmuMatch'
import { searchCatalog } from './danmuCatalog'
import { searchBili, readBiliDanmu } from './danmuBili'
import { readVideoDanmu } from './danmuVideo'
import { createDanmuCache } from './danmuCache'
import { dandanClient } from './danmuDandan'

function cleanQuery(query: DanmuQuery): DanmuQuery {
  const clean = (value: string, limit: number) => {
    if (typeof value !== 'string' || value.length > limit || /:\/\/|[\\/]|[\u0000-\u001f]/.test(value)) {
      throw new Error('请填写片名或集号，不要输入播放地址')
    }
    return value.trim()
  }
  const title = clean(query.title, 120)
  if (!title) throw new Error('请填写片名')
  const episode = /^\d{4}\/\d{2}\/\d{2}$/.test(query.episode) ? query.episode.replaceAll('/', '-') : clean(query.episode, 80)
  return { title, episode, year: String(query.year ?? '').match(/(?:19|20)\d{2}/)?.[0] }
}

function reason(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (/超时|timeout|timed out|aborted/i.test(message)) return '请求超时'
  return /^HTTP \d{3}$/.test(message) ? message : '暂不可用'
}

export function createDanmuOnline(folder: string) {
  const cache = createDanmuCache(folder)
  const searches = new Map<string, { expires: number; candidates: DanmuCandidate[] }>()
  const choices = new Map<string, DanmuCandidate>()
  let service: ReturnType<typeof dandanClient>
  let current: { id: string; controller: AbortController } | undefined

  function start(id: string) {
    if (typeof id !== 'string' || !id || id.length > 100) throw new Error('无效的查询标识')
    current?.controller.abort()
    current = { id, controller: new AbortController() }
    return current.controller.signal
  }

  function cancel(id?: string) {
    if (current && (!id || current.id === id)) {
      current.controller.abort()
      current = undefined
    }
  }

  async function search(id: string, input: DanmuQuery, address: string): Promise<DanmuSearchResult> {
    const query = cleanQuery(input)
    const signal = start(id)
    choices.clear()
    const warnings: string[] = []
    let client: ReturnType<typeof dandanClient>
    try { client = dandanClient(address.trim()) } catch {
      warnings.push('请检查弹弹play 服务地址或应用凭证')
    }
    service = client
    const sources = [
      { name: '360 影视', search: searchCatalog, timeout: 12000 },
      { name: '哔哩哔哩', search: searchBili, timeout: 6500 }
    ]
    if (client) sources.push({ name: '弹弹play', search: client.search, timeout: 8500 })
    const responses = await Promise.all(sources.map(async source => {
      const key = JSON.stringify([source.name, source.name === '弹弹play' ? address : '', query])
      const previous = searches.get(key)
      if (previous && previous.expires > Date.now()) return previous.candidates
      try {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(source.timeout)])
        const results = await source.search(query, deadline)
        signal.throwIfAborted()
        if (results.length) {
          if (searches.size >= 30) searches.delete(searches.keys().next().value!)
          searches.set(key, { expires: Date.now() + 2 * 3600_000, candidates: results })
        }
        return results
      } catch (error) {
        signal.throwIfAborted()
        warnings.push(source.name + ' ' + reason(error))
        return []
      }
    }))
    signal.throwIfAborted()
    const candidates = responses.flat()
    // 优酷目前要求平台授权，不将不可直连的播放页当成可用弹幕。
    // 不能在消歧前删除优酷，同名的真人剧和动画可能分布在不同平台。
    const { sorted, auto } = rankDanmu(query, candidates)
    const usable = sorted.filter(row => row.platform !== 'youku')
    if ((!usable.length && sorted.length) || (auto.length && auto.every(row => row.platform === 'youku'))) {
      warnings.push('优酷直连需要授权，可尝试兼容服务')
    }
    const recommended: string[] = []
    const list = usable.slice(0, 300).map(candidate => {
      const id = randomUUID()
      choices.set(id, candidate)
      if (auto.includes(candidate)) recommended.push(id)
      const { title, year, episode, platform } = candidate
      return { id, title, year, episode, platform }
    })
    return { choices: list, recommended, warnings }
  }

  async function load(id: string, ids: string[], merge: boolean): Promise<DanmuOnlineTrack> {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 6) throw new Error('请选择弹幕来源')
    const targets = ids.map(id => {
      const candidate = choices.get(id)
      if (!candidate) throw new Error('搜索结果已过期，请重新搜索')
      return { id, candidate }
    })
    if (new Set(targets.map(row => row.candidate.platform)).size !== targets.length) {
      throw new Error('每个平台请选择一集')
    }
    const client = service
    const signal = start(id)
    const warnings: string[] = []
    const loaded: string[] = []
    const groups: DanmuItem[][] = []
    async function read({ id, candidate }: typeof targets[number]) {
      const { platform, url } = candidate
      // 旧缓存已丢失平台提供的渐变色，升级后重新读取一次。
      const key = JSON.stringify([2, platform, platform === 'dandan' ? client?.root : '', url,
        platform === 'bilibili' ? candidate.episode : ''])
      const label = DANMU_PLATFORMS[platform]
      try {
        let data = await cache.read(key)
        signal.throwIfAborted()
        if (!data) {
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
          if (platform === 'dandan') data = await client?.read(url, deadline)
          else if (platform === 'bilibili') data = await readBiliDanmu(candidate, deadline)
          else data = await readVideoDanmu(candidate, deadline)
          signal.throwIfAborted()
          if (data?.length) await cache.save(key, data)
        }
        if (!data?.length) {
          warnings.push(label + ' 暂无弹幕')
          return
        }
        loaded.push(id)
        groups.push(data)
      } catch (error) {
        signal.throwIfAborted()
        warnings.push(label + ' ' + reason(error))
      }
    }

    // 自动匹配只取首个可用源。手动多选时最多并行读取两个平台。
    let cursor = 0
    const worker = async () => {
      while (cursor < targets.length && (merge || !loaded.length)) {
        signal.throwIfAborted()
        await read(targets[cursor++])
      }
    }
    await Promise.all(merge ? [worker(), worker()] : [worker()])
    signal.throwIfAborted()
    return { loaded, items: mergeDanmu(groups), warnings }
  }

  return { search, load, cancel }
}

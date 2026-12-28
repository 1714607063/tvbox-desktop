import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DANMU_PLATFORMS, type DanmuChoice, type DanmuItem, type DanmuQuery, type DanmuSearchResult
} from '@shared/danmu'
import { filterDanmuEpisode } from '@shared/danmuMatch'
import { Icon } from './icons'

interface OnlineState {
  items: DanmuItem[]
  labels: string[]
}

const empty: OnlineState = { items: [], labels: [] }
const autoKey = 'tvboxDesktop.danmu.auto'
const noResults: DanmuSearchResult = { choices: [], warnings: [], recommended: [] }

export function useDanmuSearch(query: DanmuQuery, enabled: boolean, shouldAuto: boolean) {
  const [automatic, setAutomatic] = useState(() => {
    try { return localStorage.getItem(autoKey) !== 'off' } catch { return true }
  })
  const [online, setOnline] = useState(empty)
  const [results, setResults] = useState(noResults)
  const [selected, setSelected] = useState<string[]>([])
  const [phase, setPhase] = useState<'search' | 'load' | ''>('')
  const [status, setStatus] = useState('')
  const [warnings, setWarnings] = useState<string[]>([])
  const [title, setTitle] = useState(query.title)
  const current = useRef('')
  const attempted = useRef(false)

  const cancel = useCallback(() => {
    if (current.current) {
      void window.api.danmu.cancel(current.current).catch(() => {})
      current.current = ''
    }
  }, [])

  const stop = useCallback(() => {
    cancel()
    setPhase('')
    setStatus('')
  }, [cancel])

  const run = useCallback(async (task: (id: string) => Promise<void>) => {
    cancel()
    const id = crypto.randomUUID()
    current.current = id
    attempted.current = true
    setStatus('')
    setWarnings([])
    try {
      await task(id)
    } catch (error) {
      if (current.current !== id) return
      const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : ''
      setStatus(message || '弹幕加载失败，请重试')
    } finally {
      if (current.current === id) {
        current.current = ''
        setPhase('')
      }
    }
  }, [cancel])

  const load = useCallback(async (id: string, choices: DanmuChoice[], ids: string[], merge: boolean) => {
    setPhase('load')
    const data = await window.api.danmu.load(id, ids, merge)
    if (current.current !== id) return
    setWarnings(data.warnings)
    if (!data.items.length) {
      setStatus('未获取到弹幕，请换个来源')
      return
    }
    const used = choices.filter(c => data.loaded.includes(c.id))
    setSelected(data.loaded)
    setOnline({ items: data.items, labels: used.map(c => DANMU_PLATFORMS[c.platform]) })
  }, [])

  const search = useCallback((keyword: string, auto: boolean) => {
    void run(async id => {
      setPhase('search')
      setResults(noResults)
      setSelected([])
      const data = await window.api.danmu.search(id, {
        title: keyword, episode: query.episode, year: keyword === query.title ? query.year : ''
      })
      if (current.current !== id) return
      const choices = filterDanmuEpisode(query.episode, data.choices)
      const recommended = data.recommended.filter(id => choices.some(c => c.id === id))
      setResults({ choices, recommended, warnings: data.warnings })
      if (!choices.length) {
        setStatus(data.warnings.length ? '未找到可用弹幕源' : '未找到本集弹幕')
      } else if (auto && recommended.length) {
        await load(id, choices, recommended, false)
      } else {
        setSelected(recommended.slice(0, 1))
        setStatus('请选择弹幕来源')
      }
    })
  }, [run, load, query.episode, query.title, query.year])

  useEffect(() => cancel, [cancel])
  useEffect(() => {
    if (!enabled) {
      if (current.current) {
        stop()
        attempted.current = false
      }
      return
    }
    if (!shouldAuto || !automatic || attempted.current) return
    // 快速连点选集时不必给每一集都发起搜索。
    const timer = setTimeout(() => {
      if (!attempted.current) search(query.title, true)
    }, 350)
    return () => clearTimeout(timer)
  }, [query.title, query.year, query.episode, enabled, shouldAuto, automatic, stop, search])

  function toggleAuto(value: boolean): void {
    try { localStorage.setItem(autoKey, value ? 'on' : 'off') } catch { /* 当前窗口可用 */ }
    if (!value) stop()
    else if (!online.items.length) attempted.current = false
    setAutomatic(value)
  }

  function choose(candidate: DanmuChoice): void {
    setSelected(ids => {
      if (ids.includes(candidate.id)) return ids.filter(id => id !== candidate.id)
      const other = ids.filter(id => results.choices.find(c => c.id === id)?.platform !== candidate.platform)
      return [...other, candidate.id]
    })
  }

  const busy = phase === 'search' ? '正在搜索弹幕…' : phase === 'load' ? '正在加载弹幕…' : ''
  const message = busy || status
  const summary = online.items.length ? online.labels.join('、') + ' ' + online.items.length + ' 条' : ''
  const submit = () => search(title.trim(), false)
  const apply = () => void run(id => load(id, results.choices, selected, true))
  const clear = () => { stop(); setOnline(empty); setSelected([]); setWarnings([]) }

  return {
    online, title, setTitle, episode: query.episode, submit, choose, apply, clear, stop, automatic, toggleAuto,
    choices: results.choices, warnings: [...results.warnings, ...warnings], selected, busy, message, summary
  }
}

interface SearchProps {
  search: ReturnType<typeof useDanmuSearch>
  enabled: boolean
  enable: () => void
}

export function DanmuSearch({ search: s, enabled, enable }: SearchProps): JSX.Element {
  const warning = [...new Set(s.warnings)].join(' · ')
  return (
    <div className="danmu-settings danmu-search">
      <form className="danmu-form" onSubmit={e => { e.preventDefault(); s.submit() }}>
        <input className="input" aria-label="搜索弹幕的片名" placeholder="片名" maxLength={120}
          value={s.title} onChange={e => s.setTitle(e.target.value)} />
        <input className="input" aria-label="当前播放集数" title="跟随当前播放集数" value={s.episode} readOnly />
        {s.busy ? (
          <button type="button" className="btn btn-sm" onClick={s.stop}>取消</button>
        ) : (
          <button type="submit" className="btn btn-sm btn-primary" disabled={!s.title.trim()}>
            <Icon name="search" size={13} />搜索
          </button>
        )}
      </form>
      <div className="danmu-line">
        <label title="播放时若本集没有片源弹幕，按片名和集号联网搜索">
          <input type="checkbox" checked={s.automatic} onChange={e => s.toggleAuto(e.target.checked)} />
          自动匹配
        </label>
        <span role="status">{s.message || s.summary || '按片名和集号联网查询'}</span>
        {!!s.online.items.length && (
          <button type="button" className="btn btn-sm btn-ghost" onClick={s.clear}>移除在线弹幕</button>
        )}
      </div>
      {!!s.choices.length && (
        <>
          <div className="danmu-candidates">
            {s.choices.map(row => (
              <label key={row.id}>
                <input type="checkbox" disabled={!!s.busy} checked={s.selected.includes(row.id)} onChange={() => s.choose(row)} />
                <span className="danmu-platform">{DANMU_PLATFORMS[row.platform]}</span>
                <span className="danmu-title" title={row.title}>{row.title}</span>
                <span>{row.year}</span>
                <span className="danmu-episode" title={row.episode}>{row.episode}</span>
              </label>
            ))}
          </div>
          <div className="danmu-line">
            <span>每个平台可选一个来源，多选将合并去重</span>
            <button type="button" className="btn btn-primary btn-sm" disabled={!s.selected.length || !!s.busy}
              onClick={() => { if (!enabled) enable(); s.apply() }}>
              {s.selected.length > 1 ? '合并加载（' + s.selected.length + '）' : '加载弹幕'}
            </button>
          </div>
        </>
      )}
      {warning && <div className="danmu-warning">{warning}</div>}
    </div>
  )
}

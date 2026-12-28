import type Artplayer from 'artplayer'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DanmuItem, DanmuQuery } from '@shared/danmu'
import { mergeDanmu } from '@shared/danmuMatch'
import { DanmuSearch, useDanmuSearch } from './DanmuSearch'
import { createDanmuOverlay, type DanmuOptions } from '@/utils/danmuOverlay'
import { Icon } from './icons'
import { Switch } from './Switch'
import '@/styles/danmu.css'

interface Props {
  query: DanmuQuery
  art?: Artplayer
  embedded?: DanmuItem[]
}

type Preferences = Omit<DanmuOptions, 'offset'>
const PREFS = 'tvboxDesktop.danmu'
const defaults: Preferences = { enabled: true, fontSize: 22, opacity: 0.9, area: 0.5 }

function preferences(): Preferences {
  try {
    const data = JSON.parse(localStorage.getItem(PREFS) || '{}')
    return {
      enabled: data.enabled !== false,
      fontSize: Number.isInteger(data.fontSize) && data.fontSize >= 14 && data.fontSize <= 40 ? data.fontSize : defaults.fontSize,
      opacity: Number.isFinite(data.opacity) && data.opacity >= 0.2 && data.opacity <= 1 ? data.opacity : defaults.opacity,
      area: [0.25, 0.5, 0.75, 1].includes(data.area) ? data.area : defaults.area
    }
  } catch {
    return defaults
  }
}

export function DanmuBar({ query, art, embedded }: Props): JSX.Element {
  const [prefs, setPrefs] = useState(preferences)
  const [panel, setPanel] = useState<'settings' | 'search' | ''>('')
  const [offsetInput, setOffsetInput] = useState('0')
  const offset = Math.max(-600, Math.min(600, Number(offsetInput) || 0))
  const overlay = useRef<ReturnType<typeof createDanmuOverlay> | null>(null)
  const update = (patch: Partial<Preferences>): void => setPrefs((prev) => ({ ...prev, ...patch }))

  useEffect(() => {
    try { localStorage.setItem(PREFS, JSON.stringify(prefs)) } catch { /* 当前窗口仍可调节 */ }
  }, [prefs])

  const search = useDanmuSearch(query, prefs.enabled, !!art && !embedded?.length)
  const items = useMemo(() => {
    if (!embedded?.length) return search.online.items
    return search.online.items.length ? mergeDanmu([embedded, search.online.items]) : embedded
  }, [embedded, search.online.items])

  useLayoutEffect(() => {
    if (!art) return
    const layer = createDanmuOverlay(art.video, art.template.$player)
    overlay.current = layer
    return () => { layer.destroy(); overlay.current = null }
  }, [art])

  useLayoutEffect(() => {
    overlay.current?.configure({ ...prefs, offset })
  }, [art, prefs, offset])

  useLayoutEffect(() => {
    overlay.current?.setItems(items)
  }, [art, items])

  const toggle = (
    <Switch checked={prefs.enabled} title={prefs.enabled ? '关闭弹幕' : '开启弹幕'}
      onChange={(enabled) => update({ enabled })} />
  )
  const summary = [
    embedded?.length && `片源 ${embedded.length} 条`,
    search.summary
  ].filter(Boolean).join(' · ')

  return (
    <section className="danmu-bar" aria-label="本集弹幕">
      <div className="danmu-row">
        {toggle}
        <span>弹幕</span>
        <span className="danmu-count" title={summary || search.message}>
          {search.busy || summary || search.message || (art ? '本集暂无弹幕' : '')}
        </span>
        <button type="button" className="btn btn-sm btn-ghost" aria-expanded={panel === 'settings'}
          onClick={() => setPanel(panel === 'settings' ? '' : 'settings')}>
          <Icon name="settings" size={14} />弹幕设置
        </button>
        <button type="button" className="btn btn-sm danmu-search-toggle" aria-expanded={panel === 'search'}
          onClick={() => setPanel(panel === 'search' ? '' : 'search')}>
          <Icon name="search" size={14} />搜索弹幕
        </button>
      </div>
      {art && createPortal(
        <div className="danmu-fullscreen" onClick={(event) => event.stopPropagation()}>
          {toggle} 弹幕
        </div>, art.template.$controlsLeft
      )}
      {panel === 'search' && (
        <DanmuSearch search={search} enabled={prefs.enabled} enable={() => update({ enabled: true })} />
      )}
      {panel === 'settings' && (
        <div className="danmu-settings">
          <div className="danmu-options">
            <label>字号
              <input type="range" min="14" max="40" step="1" value={prefs.fontSize}
                onChange={(e) => update({ fontSize: Number(e.target.value) })} />
              <output>{prefs.fontSize}px</output>
            </label>
            <label>不透明度
              <input type="range" min="20" max="100" step="5" value={Math.round(prefs.opacity * 100)}
                onChange={(e) => update({ opacity: Number(e.target.value) / 100 })} />
              <output>{Math.round(prefs.opacity * 100)}%</output>
            </label>
            <label>显示区域
              <select className="input" value={prefs.area} onChange={(e) => update({ area: Number(e.target.value) })}>
                <option value="0.25">1/4 屏</option><option value="0.5">半屏</option>
                <option value="0.75">3/4 屏</option><option value="1">满屏</option>
              </select>
            </label>
            <label title="调整本次播放的弹幕，正数延后，负数提前">时间偏移
              <input type="number" className="input" min="-600" max="600" step="0.5" value={offsetInput}
                onChange={(e) => setOffsetInput(e.target.value)} onBlur={() => setOffsetInput(String(offset))} />
              秒
            </label>
          </div>
        </div>
      )}
    </section>
  )
}

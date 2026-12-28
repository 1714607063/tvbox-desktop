import type Artplayer from 'artplayer'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DanmuItem, DanmuTrack } from '@shared/danmu'
import { useApp } from '@/store/useApp'
import { createDanmuOverlay, type DanmuOptions } from '@/utils/danmuOverlay'
import { Icon } from './icons'
import { Switch } from './Switch'
import '@/styles/danmu.css'

interface Props {
  trackKey: string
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

function errorText(error: unknown): string {
  return String(error instanceof Error ? error.message : error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}

export function DanmuBar({ trackKey, art, embedded }: Props): JSX.Element {
  const notify = useApp((s) => s.notify)
  const [track, setTrack] = useState<DanmuTrack>()
  const [prefs, setPrefs] = useState(preferences)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [offsetInput, setOffsetInput] = useState('0')
  const offset = Math.max(-600, Math.min(600, Number(offsetInput) || 0))
  const overlay = useRef<ReturnType<typeof createDanmuOverlay> | null>(null)
  const live = useRef(false)
  const update = (patch: Partial<Preferences>): void => setPrefs((prev) => ({ ...prev, ...patch }))

  useEffect(() => {
    let active = true
    live.current = true
    window.api.danmu.get(trackKey).then(
      (data) => { if (active) setTrack(data) },
      (err) => { if (active) notify(errorText(err), 'warn') }
    )
    return () => { active = false; live.current = false }
  }, [trackKey, notify])

  useEffect(() => {
    try { localStorage.setItem(PREFS, JSON.stringify(prefs)) } catch { /* 当前窗口仍可调节 */ }
  }, [prefs])

  const items = useMemo(
    () => [...(embedded ?? []), ...(track?.imported ?? [])],
    [embedded, track]
  )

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

  async function changeFile(remove: boolean): Promise<void> {
    if (busy) return
    if (remove && !window.confirm('移除本集导入的弹幕？原文件会保留。')) return
    setBusy(true)
    try {
      const data = remove ? await window.api.danmu.clear(trackKey) : await window.api.danmu.importFile(trackKey)
      if (!data || !live.current) return
      setTrack(data)
      setOffsetInput('0')
      if (!remove) {
        update({ enabled: true })
        notify(`已为本集导入 ${data.imported.length} 条弹幕`, 'success')
      }
    } catch (error) {
      if (live.current) notify(errorText(error), 'warn')
    } finally {
      if (live.current) setBusy(false)
    }
  }

  const toggle = (
    <Switch checked={prefs.enabled} title={prefs.enabled ? '关闭弹幕' : '开启弹幕'}
      onChange={(enabled) => update({ enabled })} />
  )
  const hasFile = !!track?.imported.length || track?.damaged
  const summary = [
    embedded?.length && `片源 ${embedded.length} 条`,
    track?.imported.length && `导入 ${track.imported.length} 条`
  ].filter(Boolean).join(' · ')

  return (
    <section className="danmu-bar" aria-label="本集弹幕">
      <div className="danmu-row">
        {toggle}
        <span>弹幕</span>
        <span className="danmu-count" title={track?.fileName}>
          {summary || (track && art ? '本集暂无弹幕' : '')}
        </span>
        <button type="button" className="btn btn-sm btn-ghost" aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          <Icon name="settings" size={14} />弹幕设置
        </button>
        <button type="button" className="btn btn-sm" disabled={busy || !track} onClick={() => void changeFile(false)}
          title="导入 XML 或 JSON 文件，替换本集上次导入的弹幕">
          <Icon name="folder" size={14} />{hasFile ? '重新导入' : '导入弹幕'}
        </button>
      </div>
      {art && createPortal(
        <div className="danmu-fullscreen" onClick={(event) => event.stopPropagation()}>
          {toggle} 弹幕
        </div>, art.template.$controlsLeft
      )}
      {track?.damaged && <span className="danmu-warning" role="alert">导入记录已损坏，请重新导入或在弹幕设置中移除。</span>}
      {expanded && (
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
          {hasFile && (
            <div className="danmu-sources">
              <span className="danmu-filename" title={track?.fileName}>{track?.fileName || '本集导入的弹幕'}</span>
              <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void changeFile(true)}>
                移除导入
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

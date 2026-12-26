import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { Icon } from './icons'

const THRESHOLD = 80

interface PullToRefreshProps {
  children: ReactNode
  disabled: boolean
  refreshing: boolean
  onRefresh: () => void
}

export function PullToRefresh({
  children,
  disabled,
  refreshing,
  onRefresh
}: PullToRefreshProps): JSX.Element {
  const root = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x: number; y: number; pulling: boolean } | null>(null)
  const [distance, setDistance] = useState(0)

  // 只在顶部接管手指下拉。上滑和列表中间的双向滚动仍交给浏览器。
  useLayoutEffect(() => {
    const el = root.current
    const scroller = el?.closest('.app-content')
    if (!el || !scroller || disabled) return
    const sync = (): void => {
      el.style.touchAction = scroller.scrollTop <= 0 ? 'pan-x pan-down pinch-zoom' : 'auto'
    }
    sync()
    scroller.addEventListener('scroll', sync)
    return () => {
      scroller.removeEventListener('scroll', sync)
      el.style.touchAction = ''
    }
  }, [disabled])

  function reset(): void {
    drag.current = null
    setDistance(0)
  }

  function start(e: PointerEvent<HTMLDivElement>): void {
    if (!e.isPrimary) return reset()
    if (disabled || e.button !== 0 || e.currentTarget.closest('.app-content')?.scrollTop !== 0) return
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, pulling: false }
  }

  function move(e: PointerEvent<HTMLDivElement>): void {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    if (!(e.buttons & 1)) return reset()
    const dy = e.clientY - d.y
    if (!d.pulling) {
      const dx = Math.abs(e.clientX - d.x)
      if (Math.max(dx, Math.abs(dy)) < 6) return
      if (dy <= dx) return reset()
      // 确认下拉才接管指针，轻点仍能打开海报，拖动松手不会误进详情。
      d.pulling = true
      e.currentTarget.setPointerCapture(e.pointerId)
    }
    setDistance(Math.max(0, Math.min(dy, 128)))
  }

  function finish(e: PointerEvent<HTMLDivElement>): void {
    const d = drag.current
    if (!d || e.pointerId !== d.id) return
    reset()
    if (disabled || !d.pulling || e.clientY - d.y < THRESHOLD) return
    if (e.currentTarget.closest('.app-content')?.scrollTop === 0) onRefresh()
  }

  const ready = distance >= THRESHOLD
  return (
    <div
      ref={root}
      className="browse-pull"
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerLeave={reset}
      onPointerCancel={reset}
      onLostPointerCapture={(e) => {
        if (e.target === e.currentTarget) reset()
      }}
      onDragStart={(e) => {
        if (drag.current) e.preventDefault()
      }}
    >
      <div
        role="status"
        className={`browse-pull-hint hstack fs-13${ready || refreshing ? ' active' : ''}`}
        style={{ height: refreshing ? 36 : distance / 2, transition: distance ? 'none' : undefined }}
      >
        {refreshing ? (
          <><span className="spin" />正在刷新…</>
        ) : distance > 0 ? (
          <><Icon name="refresh" size={14} />{ready ? '松开刷新' : '下拉刷新'}</>
        ) : null}
      </div>
      {children}
    </div>
  )
}

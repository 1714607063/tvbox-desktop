import type { DanmuItem } from '@shared/danmu'

export interface DanmuOptions {
  enabled: boolean
  opacity: number
  fontSize: number
  area: number
  /** 秒，正值延后显示 */
  offset: number
}

const SCROLL_SECONDS = 8
const FIXED_SECONDS = 4
const MAX_VISIBLE = 72
const PADDING = 8

interface Active {
  item: DanmuItem
  node: HTMLSpanElement
  lane: number
  spanWidth: number
}

// 二分定位当前播放时间之后的第一条，跳转时只需恢复仍在画面内的弹幕。
function upperBound(items: DanmuItem[], time: number): number {
  let low = 0, high = items.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (items[mid].time <= time) low = mid + 1
    else high = mid
  }
  return low
}

export function createDanmuOverlay(video: HTMLVideoElement, host: HTMLElement) {
  const layer = document.createElement('div')
  layer.className = 'tvbox-danmu'
  layer.setAttribute('aria-hidden', 'true')
  layer.style.cssText = `
    position: absolute; inset: 0; overflow: hidden; pointer-events: none;
    contain: strict; user-select: none; z-index: 30; font-weight: 600;
    white-space: nowrap; text-shadow: 0 1px 3px #000, 1px 0 2px #000, -1px 0 2px #000, 0 -1px 2px #000;
  `
  // ArtPlayer 全屏时会移动播放器本身。把弹幕放在内部，始终在控件下方。
  const mount = host.querySelector('.art-danmuku') ?? host
  mount.append(layer)

  let options: DanmuOptions = { enabled: true, opacity: 0.9, fontSize: 22, area: 0.5, offset: 0 }
  let items: DanmuItem[] = []
  let active: Active[] = []
  let width = 0, lines = 0, lineHeight = 0
  let cursor = 0, lastTime = -Infinity
  let frame = 0, destroyed = false

  function reset(): void {
    layer.replaceChildren()
    active = []
    lastTime = -Infinity
  }

  function render(): void {
    // 位置只取决于媒体时钟。暂停、缓冲、倍速时不会积累动画误差。
    const now = video.currentTime - options.offset
    if (now === lastTime) return
    const end = upperBound(items, now)
    const restoring = now < lastTime || now - lastTime > 1
    if (restoring) {
      reset()
      cursor = upperBound(items, now - SCROLL_SECONDS)
    }
    lastTime = now
    const speed = (width + PADDING) / SCROLL_SECONDS
    const tails: (Active | undefined)[] = []
    active = active.filter(entry => {
      const { node, item, lane } = entry
      if (now - item.time >= (item.mode ? FIXED_SECONDS : SCROLL_SECONDS)) {
        node.remove()
        return false
      }
      tails[lane] = entry
      return true
    })

    // 限制单帧处理量。没有空闲轨道时跳过该条，避免遮挡正在显示的弹幕。
    const start = Math.max(cursor, end - MAX_VISIBLE * 4)
    cursor = end
    // 跳转或中途加载时先安放最接近播放位置的弹幕，再恢复较早但仍在画面内的弹幕。
    const pending = restoring ? items.slice(start, end).sort((a, b) => b.time - a.time) : undefined
    for (let i = start; i < end && active.length < MAX_VISIBLE; i++) {
      const item = pending ? pending[i - start] : items[i]
      if (now - item.time >= (item.mode ? FIXED_SECONDS : SCROLL_SECONDS)) continue
      // 所有滚动弹幕右边缘同速移动。为新文字保留足够的宽度，无需逐条强制浏览器回流。
      const spanWidth = Math.min(width, Math.ceil((item.text.length + 1) * options.fontSize * 1.1))
      let lane = -1
      for (let n = 0; n < lines; n++) {
        const row = item.mode === 2 ? lines - 1 - n : n
        const tail = tails[row]
        // 右边缘同速移动，相邻两条之间必须能容纳较晚出现的那条。
        if (!tail || (!item.mode && !tail.item.mode &&
            Math.abs(item.time - tail.item.time) * speed >= (restoring ? tail.spanWidth : spanWidth) + 18)) {
          lane = row
          break
        }
      }
      if (lane < 0) continue
      const node = document.createElement('span')
      node.textContent = item.text
      node.style.cssText = 'position:absolute;overflow:hidden;text-overflow:ellipsis;pointer-events:none;'
      node.style.color = item.color
      if (item.endColor && /^#[\da-f]{6}$/i.test(item.color) && /^#[\da-f]{6}$/i.test(item.endColor)) {
        node.style.backgroundImage = `linear-gradient(to right, ${item.color}, ${item.endColor})`
        node.style.backgroundClip = 'text'
        node.style.webkitTextFillColor = 'transparent'
        node.style.textShadow = 'none'
        node.style.filter = 'drop-shadow(0 1px 2px #000) drop-shadow(0 -1px 1px #000)'
      }
      node.style.maxWidth = spanWidth + 'px'
      node.style.top = PADDING + lane * lineHeight + 'px'
      if (item.mode) {
        node.style.left = '50%'
        node.style.transform = 'translateX(-50%)'
      } else {
        node.style.right = PADDING + 'px'
      }
      layer.append(node)
      const entry = { item, node, lane, spanWidth }
      tails[lane] = entry
      active.push(entry)
    }
    if (restoring) active.sort((a, b) => a.item.time - b.item.time)
    for (const { item, node } of active) {
      if (!item.mode) node.style.transform = `translate3d(${(item.time - now) * speed}px,0,0)`
    }
  }

  function tick(): void {
    frame = 0
    if (destroyed || !options.enabled || !lines || !items.length) return
    render()
    // 弹幕稀疏时交给 timeupdate 唤醒，按倍速预留约一秒的实际时间。
    const upcoming = cursor < items.length && items[cursor].time - lastTime <= Math.max(1, video.playbackRate)
    if (!video.paused && !video.ended && (upcoming || active.length)) {
      frame = requestAnimationFrame(tick)
    }
  }

  function sync(event?: Event): void {
    if (frame) cancelAnimationFrame(frame)
    if (event?.type === 'seeking') reset()
    tick()
  }

  function resize(): void {
    if (destroyed) return
    width = Math.max(0, host.clientWidth - PADDING * 2)
    lineHeight = Math.ceil(options.fontSize * 1.36)
    const available = host.clientHeight * options.area - PADDING * 2
    lines = width && available > 0 ? Math.max(1, Math.floor(available / lineHeight)) : 0
    layer.style.fontSize = options.fontSize + 'px'
    layer.style.lineHeight = lineHeight + 'px'
    layer.style.opacity = String(options.opacity)
    reset()
    sync()
  }

  const observer = new ResizeObserver(resize)
  observer.observe(host)
  const events = ['play', 'pause', 'ratechange', 'timeupdate', 'seeking', 'seeked', 'loadedmetadata', 'ended']
  for (const event of events) video.addEventListener(event, sync)
  resize()

  return {
    setItems(next: DanmuItem[]) {
      if (destroyed) return
      items = next.filter(item => Number.isFinite(item.time) && item.text).sort((a, b) => a.time - b.time)
      reset()
      sync()
    },
    configure(next: DanmuOptions) {
      if (destroyed) return
      options = { ...next }
      resize()
    },
    destroy() {
      destroyed = true
      if (frame) cancelAnimationFrame(frame)
      observer.disconnect()
      for (const event of events) video.removeEventListener(event, sync)
      items = []
      reset()
      layer.remove()
    }
  }
}

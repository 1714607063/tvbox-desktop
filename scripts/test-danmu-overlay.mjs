// node scripts/test-danmu-overlay.mjs。模拟视频时钟和播放器 DOM，无需浏览器、服务器或真实视频。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/renderer/src/utils/danmuOverlay.ts', import.meta.url))],
  platform: 'browser', format: 'esm', bundle: true, write: false
})
const { createDanmuOverlay } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

class Element {
  style = {}
  children = []
  attributes = {}
  set innerHTML(_) { assert.fail('弹幕必须作为纯文本渲染') }
  setAttribute(key, value) { this.attributes[key] = value }
  querySelector(selector) { return selector === '.art-danmuku' ? this.danmuku : null }
  append(child) { this.children.push(child); child.parent = this }
  remove() { this.parent.children = this.parent.children.filter(node => node !== this) }
  replaceChildren() { this.children = [] }
}

const defaults = { enabled: true, opacity: 0.85, fontSize: 20, area: 0.5, offset: 0 }
const item = (time, text, mode = 0) => ({ time, text, mode, color: '#ffee77' })

function player(t, slot = true) {
  const frames = new Map()
  const host = Object.assign(new Element(), { clientWidth: 800, clientHeight: 450 })
  if (slot) host.danmuku = new Element()
  const video = Object.assign(new EventTarget(), { paused: true, ended: false, currentTime: 0, playbackRate: 1 })
  let resize, sequence = 0
  const globals = {
    document: { createElement: tag => tag === 'canvas' ? { getContext: () => ({
      measureText(text) { return { width: text.length * parseFloat(this.font.split(' ')[1]) } }
    }) } : new Element() },
    getComputedStyle: el => ({ ...el.style, fontWeight: '600', fontFamily: 'sans-serif' }),
    requestAnimationFrame(callback) { frames.set(++sequence, callback); return sequence },
    cancelAnimationFrame(id) { frames.delete(id) },
    ResizeObserver: class {
      constructor(cb) { resize = cb }
      observe(element) { assert.equal(element, host) }
      disconnect() { resize = undefined }
    }
  }
  Object.assign(globalThis, globals)
  const overlay = createDanmuOverlay(video, host)
  const layer = (host.danmuku ?? host).children[0]
  overlay.configure(defaults)
  t.after(() => {
    overlay.destroy()
    for (const key of Object.keys(globals)) delete globalThis[key]
  })
  const seek = time => { video.currentTime = time; video.dispatchEvent(new Event('seeked')) }
  const frame = time => {
    video.currentTime = time
    assert.equal(frames.size, 1)
    const [[id, callback]] = frames
    frames.delete(id)
    callback()
  }
  const texts = () => layer.children.map(c => c.textContent)
  return { host, video, overlay, layer, texts, seek, frame, frames, resize: () => resize?.(), observing: () => !!resize }
}

test('按时间排序，在对应时刻显示弹幕，普通文本不会解析成 HTML', t => {
  const { overlay, layer, texts, seek, frames } = player(t)
  const markup = '<img src=x onerror="alert(1)">'
  seek(12.3456)
  const input = [item(40, '以后'), item(0, '过去'), item(12.346, markup)]
  overlay.setItems(input)
  assert.equal(input[0].time, 40)
  assert.deepEqual(texts(), [])
  seek(12.346)
  assert.deepEqual(texts(), [markup])
  assert.equal(frames.size, 0)
  assert.equal(layer.attributes['aria-hidden'], 'true')
  assert.match(layer.style.cssText, /pointer-events:\s*none/)
  assert.equal(layer.children[0].style.color, '#ffee77')
  assert.equal(layer.children[0].style.right, undefined)
  seek(41)
  assert.deepEqual(texts(), ['以后'])
  seek(0)
  assert.deepEqual(texts(), ['过去'])
  overlay.setItems([])
  assert.deepEqual(texts(), [])
})

const left = node => Number(node.style.transform.match(/translate3d\(([-\d.]+)px/)[1])

test('同秒弹幕从首字入场，长短文字与等长文字自然错开，跳转后位置不变', t => {
  const { overlay, layer, seek, texts } = player(t)
  overlay.setItems([item(2, '短句'), item(2, '同一秒的另一条长弹幕'), item(2, '好看')])
  seek(1.999)
  assert.deepEqual(texts(), [])
  seek(2)
  assert.equal(layer.children.length, 3)
  assert.ok(layer.children.every(node => left(node) === 792))
  seek(5)
  const positions = layer.children.map(left)
  assert.ok(positions[1] < positions[0])
  assert.notEqual(positions[0], positions[2])
  const right = layer.children.map(node => left(node) + parseFloat(node.style.maxWidth))
  assert.ok(Math.abs(right[1] - right[0]) > 50)
  seek(20)
  seek(5)
  assert.deepEqual(layer.children.map(left), positions)
})

test('同轨长弹幕不能追上前面的短弹幕，恢复时倒序分轨也不重叠', t => {
  const { overlay, layer, seek } = player(t)
  const rows = [item(0, '短'), item(1, '这一条很长会追上前一条短弹幕')]
  overlay.setItems(rows)
  seek(1)
  const lanes = () => layer.children.map(node => node.style.top)
  assert.equal(new Set(lanes()).size, 2)
  seek(20)
  seek(4)
  assert.equal(new Set(lanes()).size, 2)
  overlay.setItems([item(0, '短'), item(3, '后续')])
  assert.equal(layer.children.length, 2)
  assert.equal(new Set(lanes()).size, 1)
})

test('倍速、缓冲、暂停和恢复始终以视频时间为准，拖动后恢复相同位置', t => {
  const { overlay, video, layer, frames, seek, frame } = player(t)
  overlay.setItems([item(0, '滚动')])
  video.paused = false
  video.dispatchEvent(new Event('play'))
  const position = () => layer.children[0].style.transform
  frame(1)
  const atOne = position()
  frame(1)
  assert.equal(position(), atOne)
  video.playbackRate = 2
  frame(3)
  assert.notEqual(position(), atOne)
  video.paused = true
  video.dispatchEvent(new Event('pause'))
  assert.equal(frames.size, 0)
  seek(1)
  assert.equal(position(), atOne)
  video.paused = false
  video.dispatchEvent(new Event('play'))
  frame(8)
  assert.equal(layer.children.length, 0)
  assert.equal(frames.size, 0)
})

test('中途加载和跳转时优先显示当前时刻，密集弹幕不提前也不排队延后', t => {
  const { overlay, host, resize, seek, texts, layer } = player(t)
  host.clientHeight = 88
  resize()
  seek(65.125)
  const current = { ...item(65.125, '本条', 1), endColor: '#00ffaa' }
  overlay.setItems([item(64, '前一条', 1), current, item(65.126, '后一条', 1)])
  assert.deepEqual(texts(), ['本条'])
  assert.equal(layer.children[0].style.backgroundImage, 'linear-gradient(to right, #ffee77, #00ffaa)')
  seek(65.126)
  assert.deepEqual(texts(), ['本条'])
  seek(65.124)
  assert.deepEqual(texts(), ['前一条'])
  seek(80)
  seek(65.125)
  assert.deepEqual(texts(), ['本条'])
})

test('弹幕稀疏时停用动画帧，提高倍速后及时唤醒', t => {
  const { overlay, video, frames, frame, texts } = player(t)
  video.paused = false
  overlay.setItems([item(3, '三秒')])
  assert.equal(frames.size, 0)
  video.playbackRate = 4
  video.dispatchEvent(new Event('ratechange'))
  frame(2.9)
  assert.deepEqual(texts(), [])
  frame(3)
  assert.deepEqual(texts(), ['三秒'])
})

test('顶底弹幕分轨、全屏后重排，支持开关、字号、透明度、显示范围和正负偏移', t => {
  const { overlay, layer, host, texts, resize, seek } = player(t)
  overlay.configure({ ...defaults, offset: 2 })
  overlay.setItems([item(0, '顶部', 1), item(0, '底部', 2), item(0, '滚动')])
  assert.deepEqual(texts(), [])
  seek(2)
  const [top, bottom, rolling] = layer.children
  assert.notEqual(top.style.top, bottom.style.top)
  assert.notEqual(rolling.style.top, top.style.top)
  assert.equal(top.style.transform, 'translateX(-50%)')
  assert.ok(parseFloat(bottom.style.top) < 225)
  host.clientWidth = 1920
  host.clientHeight = 1080
  resize()
  assert.ok(parseFloat(layer.children[1].style.top) > 225)
  overlay.configure({ ...defaults, opacity: 0.4, fontSize: 30, area: 1 })
  assert.equal(layer.style.opacity, '0.4')
  assert.equal(layer.style.fontSize, '30px')
  assert.ok(parseFloat(layer.children[1].style.top) > 540)
  overlay.configure({ ...defaults, enabled: false })
  assert.deepEqual(texts(), [])
  overlay.configure({ ...defaults, offset: -2 })
  assert.deepEqual(texts(), ['滚动'])
  seek(0)
  overlay.setItems([item(2, '提前出现')])
  assert.deepEqual(texts(), ['提前出现'])
})

test('密集弹幕限制可见数和重叠，不替换已占用轨道上的内容', t => {
  const { overlay, layer, texts, seek } = player(t)
  const input = Array.from({ length: 10000 }, (_, i) => item(5, '弹幕' + i))
  seek(5)
  overlay.setItems([...input, item(5.1, '无空轨道')])
  assert.ok(layer.children.length > 0 && layer.children.length <= 8)
  assert.equal(new Set(layer.children.map(c => c.style.top)).size, layer.children.length)
  const visible = texts()
  seek(5.1)
  assert.deepEqual(texts(), visible)
  seek(50)
  assert.deepEqual(texts(), [])
})

test('切集时移除覆盖层、动画帧和监听器，迟到的数据不会重新显示', t => {
  const { overlay, video, host, frames, seek, observing } = player(t, false)
  video.paused = false
  overlay.setItems([item(0, '第一集')])
  assert.equal(host.children.length, 1)
  assert.equal(frames.size, 1)
  overlay.destroy()
  seek(0)
  overlay.setItems([item(0, '过期响应')])
  assert.equal(observing(), false)
  assert.equal(frames.size, 0)
  assert.equal(host.children.length, 0)
})

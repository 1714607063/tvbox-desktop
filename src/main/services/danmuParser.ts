import { load } from 'cheerio'
import type { DanmuItem } from '@shared/danmu'

export const MAX_DANMU_BYTES = 8 * 1024 * 1024
export const MAX_DANMU_COUNT = 50_000
export const MAX_DANMU_TEXT = 500

function number(value: unknown): number {
  if (typeof value === 'number') return value
  return typeof value === 'string' && value.trim() ? Number(value) : NaN
}

/** 只向渲染进程传递纯 RGB 色值。B 站和弹弹play 的 p 字段即使是六位数字也按十进制读。 */
export function danmuColor(value: unknown, format: 'hex' | 'decimal' = 'hex'): string | undefined {
  if (typeof value === 'string') {
    const s = value.trim()
    if (/^#[\da-f]{3}$/i.test(s)) return s.toLowerCase().replace(/[\da-f]/g, '$&$&')
    if (/^(?:#|0x)[\da-f]{6}$/i.test(s) || (format === 'hex' && /^[\da-f]{6}$/i.test(s))) {
      return '#' + s.slice(-6).toLowerCase()
    }
    if (!/^\d{1,8}$/.test(s)) return
    value = Number(s)
  } else if (value && typeof value === 'object') {
    const { r, g, b } = value as Record<string, unknown>
    const channels = [r, g, b]
    if (!channels.every(c => typeof c === 'number' && Number.isInteger(c) && c >= 0 && c <= 255)) return
    return '#' + channels.map(c => Number(c).toString(16).padStart(2, '0')).join('')
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffff) {
    return '#' + value.toString(16).padStart(6, '0')
  }
}

export function cleanDanmuText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
}

export function danmuItem(at: unknown, value: unknown, rgb: string | undefined, mode: DanmuItem['mode'], endColor?: string): DanmuItem | undefined {
  const time = number(at)
  if (!Number.isFinite(time) || time < 0 || typeof value !== 'string') return
  const text = cleanDanmuText(value)
  if (!text || text.length > MAX_DANMU_TEXT) return
  const color = rgb ?? '#ffffff'
  return { time, text, mode, color, ...(endColor && endColor !== color ? { endColor } : {}) }
}

// B 站 p 是「时间,模式,字号,颜色,…」，弹弹play p 是「时间,模式,颜色,用户」。
function packed(p: string, text: unknown, xml: boolean): DanmuItem | undefined {
  const fields = p.split(',', 5)
  const mode = number(fields[1])
  // 特殊弹幕的正文可能是轨迹或脚本数据，不能当作普通文字显示。
  if (mode >= 7) return
  return danmuItem(fields[0], text, danmuColor(fields[xml ? 3 : 2], 'decimal'), mode === 5 ? 1 : mode === 4 ? 2 : 0)
}

function jsonItem(input: unknown): DanmuItem | undefined {
  if (!input || typeof input !== 'object') return
  const row = input as Record<string, unknown>
  if (typeof row.p === 'string') return packed(row.p, row.m ?? row.text, false)
  const mode = number(row.mode)
  return danmuItem(row.time, row.text, danmuColor(row.color), mode === 1 || mode === 2 ? mode : 0, danmuColor(row.endColor))
}

function limit(count: number): void {
  if (count > MAX_DANMU_COUNT) throw new Error('弹幕数量超过 5 万条')
}

/** 仅解析已取得的文本，不访问地址、不加载外部实体，也不转发原始样式或 HTML。 */
export function parseDanmu(text: string): DanmuItem[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_DANMU_BYTES) throw new Error('弹幕数据不能超过 8 MiB')
  const body = text.trim()
  const items: DanmuItem[] = []
  if (body.startsWith('<')) {
    if (/<!DOCTYPE|<!ENTITY/i.test(body)) throw new Error('不支持带文档类型或实体声明的弹幕')
    // 建立 DOM 前先限制标签总量，防止密集空标签占用过多内存。
    let tags = 0
    for (let i = body.indexOf('<'); i >= 0; i = body.indexOf('<', i + 1)) {
      if (++tags > MAX_DANMU_COUNT * 4) throw new Error('弹幕 XML 标签过多')
    }
    const $ = load(body, { xml: true })
    const entries = $('d[p]')
    limit(entries.length)
    entries.each((_i, node) => {
      if (node.children.some(child => child.type === 'tag')) return
      const row = packed(node.attribs.p, $(node).text(), true)
      if (row) items.push(row)
    })
  } else {
    let data
    try {
      data = JSON.parse(body)
    } catch {
      throw new Error('无法解析弹幕数据')
    }
    const entries = Array.isArray(data) ? data :
      data?.comments ?? data?.danmu ?? data?.danmaku ?? data?.danmuku ?? data?.data
    if (!Array.isArray(entries)) throw new Error('JSON 中没有弹幕列表')
    limit(entries.length)
    for (const entry of entries) {
      const row = jsonItem(entry)
      if (row) items.push(row)
    }
  }
  if (!items.length) throw new Error('没有找到包含时间和文字的有效弹幕')
  return items.sort((a, b) => a.time - b.time)
}

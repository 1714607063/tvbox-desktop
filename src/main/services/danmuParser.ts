import { load } from 'cheerio'
import type { DanmuItem } from '@shared/danmu'

export const MAX_DANMU_BYTES = 8 * 1024 * 1024
export const MAX_DANMU_COUNT = 50_000
export const MAX_IMPORTED_TEXT = 500

function number(value: unknown): number {
  if (typeof value === 'number') return value
  return typeof value === 'string' && value.trim() ? Number(value) : NaN
}

function color(value: unknown): string {
  if (typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)) return value.toLowerCase()
  if (typeof value === 'string' && /^#[\da-f]{3}$/i.test(value)) {
    return value.toLowerCase().replace(/[\da-f]/g, '$&$&')
  }
  const n = number(value)
  return Number.isInteger(n) && n >= 0 && n <= 0xffffff ? '#' + n.toString(16).padStart(6, '0') : '#ffffff'
}

export function cleanDanmuText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
}

function item(at: unknown, value: unknown, rgb: unknown, mode: DanmuItem['mode']): DanmuItem | undefined {
  const time = number(at)
  if (!Number.isFinite(time) || time < 0 || typeof value !== 'string') return
  const text = cleanDanmuText(value)
  if (!text || text.length > MAX_IMPORTED_TEXT) return
  return { time, text, mode, color: color(rgb) }
}

// B 站 p 是「时间,模式,字号,颜色,…」，弹弹play p 是「时间,模式,颜色,用户」。
function packed(p: string, text: unknown, xml: boolean): DanmuItem | undefined {
  const fields = p.split(',', 5)
  const mode = number(fields[1])
  // 特殊弹幕的正文可能是轨迹或脚本数据，不能当作普通文字显示。
  if (mode >= 7) return
  return item(fields[0], text, fields[xml ? 3 : 2], mode === 5 ? 1 : mode === 4 ? 2 : 0)
}

function jsonItem(input: unknown): DanmuItem | undefined {
  if (!input || typeof input !== 'object') return
  const row = input as Record<string, unknown>
  if (typeof row.p === 'string') return packed(row.p, row.m ?? row.text, false)
  const mode = number(row.mode)
  return item(row.time, row.text, row.color, mode === 1 || mode === 2 ? mode : 0)
}

function limit(count: number): void {
  if (count > MAX_DANMU_COUNT) throw new Error('弹幕数量超过 5 万条')
}

/** 仅解析已取得的文本，不访问地址、不加载外部实体，也不转发原始样式或 HTML。 */
export function parseDanmu(text: string): DanmuItem[] {
  if (Buffer.byteLength(text, 'utf8') > MAX_DANMU_BYTES) throw new Error('弹幕文件不能超过 8 MiB')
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
      throw new Error('无法解析弹幕，请选择 XML 或 JSON 文件')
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

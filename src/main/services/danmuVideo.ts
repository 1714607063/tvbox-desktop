import { promisify } from 'node:util'
import { unzip } from 'node:zlib'
import { load } from 'cheerio'
import type { DanmuCandidate, DanmuItem } from '@shared/danmu'
import { getBytes, getJson } from './danmuHttp'
import { cleanDanmuText, MAX_DANMU_BYTES, MAX_DANMU_COUNT, MAX_DANMU_TEXT } from './danmuParser'

const decompress = promisify(unzip)
const MiB = 1024 * 1024
type SegmentReader = (bytes: Buffer) => DanmuItem[] | Promise<DanmuItem[]>

function blocked(error: unknown): error is Error {
  return error instanceof Error && /^HTTP (401|403|429)$/.test(error.message)
}

function number(value: unknown): number {
  return typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
}

function append(items: DanmuItem[], time: number, raw: unknown, rgb: unknown, position: number): void {
  if (!Number.isFinite(time) || time < 0 || time > 86400 || typeof raw !== 'string') return
  const text = cleanDanmuText(raw)
  if (!text || text.length > MAX_DANMU_TEXT) return
  const color = typeof rgb === 'string' && /^#?[\da-f]{6}$/i.test(rgb) ? '#' + rgb.slice(-6).toLowerCase() : '#ffffff'
  items.push({ time, text, color, mode: position === 1 || position === 2 ? position : 0 })
}

function sample<T>(list: T[], max: number): T[] {
  if (list.length <= max) return list
  return Array.from({ length: max }, (_, i) => list[Math.floor(i * (list.length - 1) / (max - 1))])
}

// 限制同时下载的分段数和整集总流量。单段不可用时继续，连续失败则停止请求。
async function segments(
  urls: string[], read: SegmentReader, signal: AbortSignal, caller: AbortSignal
): Promise<DanmuItem[]> {
  signal.throwIfAborted()
  if (!urls.length) return []
  const batches: DanmuItem[][] = []
  const quota = Math.ceil(2 * MAX_DANMU_COUNT / urls.length)
  let cursor = 0, total = 0, failures = 0
  let denied: Error | undefined
  async function worker(): Promise<void> {
    while (cursor < urls.length && !signal.aborted && !denied && total < 64 * MiB && failures < 6) {
      const index = cursor++
      try {
        const bytes = await getBytes(urls[index], signal)
        signal.throwIfAborted()
        total += bytes.length
        if (bytes.length > 2 * MiB || total > 64 * MiB) throw new Error('弹幕分段过大')
        const items = await read(bytes)
        batches.push(sample(items, quota))
        failures = 0
      } catch (error) {
        if (blocked(error)) denied = error
        failures++
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, urls.length) }, worker))
  // 主动取消时绝不再提交旧集数据。仅内部超时允许返回已取得的部分。
  caller.throwIfAborted()
  if (!batches.length) {
    signal.throwIfAborted()
    if (denied) throw denied
    throw new Error('未能读取弹幕分段')
  }
  return sample(batches.flat().sort((a, b) => a.time - b.time), MAX_DANMU_COUNT)
}

function qqSegment(bytes: Buffer): DanmuItem[] {
  const rows = JSON.parse(bytes.toString('utf8'))?.barrage_list
  if (!Array.isArray(rows) || rows.length > MAX_DANMU_COUNT) throw new Error('腾讯视频弹幕格式异常')
  const items: DanmuItem[] = []
  for (const row of rows) {
    let style = row?.content_style
    if (typeof style === 'string') {
      try { style = style ? JSON.parse(style) : null } catch { style = null }
    }
    append(items, number(row?.time_offset) / 1000, row?.content,
      style?.gradient_colors?.[0] ?? style?.color, number(style?.position) - 1)
  }
  return items
}

async function qqUrls(page: URL, signal: AbortSignal): Promise<string[]> {
  const vid = /^\/x\/(?:cover\/[\da-z]+|page)\/([\da-z]+)\.html$/i.exec(page.pathname)?.[1]
    ?? page.searchParams.get('vid')
  if (!vid || !/^[a-z0-9]{8,20}$/i.test(vid)) throw new Error('腾讯视频链接缺少分集编号')
  const base = 'https://dm.video.qq.com/barrage/'
  const info = await getJson(base + 'base/' + vid, signal)
  if (!info?.segment_index || typeof info.segment_index !== 'object') return []
  const entries = Object.values<{ segment_start?: unknown; segment_name?: string }>(info.segment_index)
  if (entries.length > 4096) throw new Error('腾讯视频分段索引过大')
  const names = new Set<string>()
  for (const entry of entries.sort((a, b) => number(a?.segment_start) - number(b?.segment_start))) {
    const name = entry?.segment_name
    if (typeof name === 'string' && /^[\w-]{1,48}(?:\/[\w-]{1,48}){0,5}$/.test(name)) names.add(name)
  }
  return sample([...names], 240).map(name => base + 'segment/' + vid + '/' + name)
}

async function iqiyiSegment(bytes: Buffer): Promise<DanmuItem[]> {
  const raw = await decompress(bytes, { maxOutputLength: MAX_DANMU_BYTES })
  const xml = raw.toString('utf8')
  if (!xml.includes('<danmu') || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('爱奇艺弹幕格式异常')
  // 每条弹幕含大量用户资料和扩展字段。仅提取四个标量，避免为整段展开大型 DOM。
  const items: DanmuItem[] = []
  for (const block of xml.split('<bulletInfo>', 10_001).slice(1)) {
    const end = block.indexOf('</bulletInfo>')
    if (end < 0 || end > 64 * 1024) continue
    const field = (name: string): string => {
      const from = block.indexOf('<' + name + '>')
      const to = block.indexOf('</' + name + '>')
      return from >= 0 && to > from && to < end ? block.slice(from + name.length + 2, to) : ''
    }
    const body = field('content')
    if (body.length > 8 * 1024) continue
    // 创建独立字符串，避免保存的短评引用整段解压后的 XML。
    const text = /[<&]/.test(body) ? load(body, { xml: true }).text() : Buffer.from(body).toString()
    append(items, number(field('showTime')), text, field('color'), number(field('position')))
  }
  return items
}

async function iqiyiUrls(page: URL, signal: AbortSignal): Promise<string[]> {
  const slug = /^\/v_([a-z0-9]{1,10})\.html$/i.exec(page.pathname)?.[1]
  if (!slug) throw new Error('爱奇艺链接缺少分集编号')
  // 播放页路径使用 36 进制的公开视频编号，元数据与弹幕分段使用对应的十进制 tvid。
  const id = String(BigInt(parseInt(slug, 36)) ^ 0x75706971676cn)
  const info = await getJson('https://pcw-api.iqiyi.com/video/video/baseinfo/' + id, signal)
  const duration = number(info?.data?.durationSec)
  if (info?.data?.displayBarrage === false || !Number.isFinite(duration) || duration <= 0) return []
  const padded = id.padStart(4, '0')
  const prefix = 'https://cmts.iqiyi.com/bullet/' + padded.slice(-4, -2) + '/' + padded.slice(-2) + '/' + id
  return Array.from({ length: Math.min(48, Math.ceil(duration / 300)) }, (_, i) => prefix + '_300_' + (i + 1) + '.z')
}

function mangoSegment(bytes: Buffer): DanmuItem[] {
  const rows = JSON.parse(bytes.toString('utf8'))?.data?.items
  if (!Array.isArray(rows) || rows.length > MAX_DANMU_COUNT) throw new Error('芒果 TV 弹幕格式异常')
  const items: DanmuItem[] = []
  for (const row of rows) {
    const rgb = row?.v2_color?.color_left
    const channels = [rgb?.r, rgb?.g, rgb?.b]
    const color = channels.every(c => Number.isInteger(c) && c >= 0 && c <= 255)
      ? channels.map(c => c.toString(16).padStart(2, '0')).join('') : row?.v2_color
    append(items, number(row?.time) / 1000, row?.content, color, number(row?.v2_position))
  }
  return items
}

async function mangoUrls(page: URL, signal: AbortSignal): Promise<string[]> {
  const ids = /^\/[bh]\/(\d{1,16})\/(\d{1,16})\.html$/.exec(page.pathname)
  if (!ids) throw new Error('芒果 TV 链接缺少分集编号')
  const query = 'vid=' + ids[2] + '&cid=' + ids[1]
  const info = await getJson('https://pcweb.api.mgtv.com/video/info?' + query, signal)
  const stamp = String(info?.data?.info?.time ?? '')
  if (!/^\d{1,6}(?::[0-5]\d){0,2}$/.test(stamp)) return []
  const duration = stamp.split(':').reduce((s, part) => s * 60 + Number(part), 0)
  if (!duration) return []
  const base = 'https://galaxy.bz.mgtv.com/'
  const control = await getJson(base + 'getctlbarrage?' + query, signal).catch(error => {
    if (blocked(error)) throw error
    return null
  })
  signal.throwIfAborted()
  if (control?.data?.switcher === false) return []
  const host = String(control?.data?.cdn_list ?? '').split(',').map(s => s.trim())
    .find(s => s === 'bullet-ali.hitv.com' || s === 'bullet-ws.hitv.com')
  const version = String(control?.data?.cdn_version ?? '').replace(/^\/|\/$/g, '')
  const cdn = host && /^bullet(?:\/[\w-]{1,48}){1,10}$/.test(version) ? 'https://' + host + '/' + version + '/' : ''
  return Array.from({ length: Math.min(180, Math.ceil(duration / 60)) }, (_, i) =>
    cdn ? cdn + i + '.json' : base + 'rdbarrage?' + query + '&time=' + i * 60_000)
}

/** 播放页仅用于识别分集，不向页面或其查询参数提供的任意地址发请求。 */
export async function readVideoDanmu(candidate: DanmuCandidate, signal: AbortSignal): Promise<DanmuItem[]> {
  signal.throwIfAborted()
  const page = new URL(candidate.url)
  if (!['http:', 'https:'].includes(page.protocol) || page.port || page.username || page.password) {
    throw new Error('不支持该播放页地址')
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)])
  if (candidate.platform === 'qq' && page.hostname === 'v.qq.com') {
    return segments(await qqUrls(page, deadline), qqSegment, deadline, signal)
  }
  if (candidate.platform === 'iqiyi' && ['www.iqiyi.com', 'm.iqiyi.com'].includes(page.hostname)) {
    return segments(await iqiyiUrls(page, deadline), iqiyiSegment, deadline, signal)
  }
  if (candidate.platform === 'mgtv' && ['www.mgtv.com', 'm.mgtv.com'].includes(page.hostname)) {
    return segments(await mangoUrls(page, deadline), mangoSegment, deadline, signal)
  }
  throw new Error('播放页与弹幕平台不匹配')
}

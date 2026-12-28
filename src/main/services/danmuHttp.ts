import { decodeResponse, parseLooseJson, request, type RawResponse } from './http'

// 弹幕走独立的公开请求，不继承订阅头、播放器 Cookie、登录信息或视频地址。
const sites: Record<string, string> = {
  '360kan.com': 'https://www.360kan.com/',
  'iqiyi.com': 'https://www.iqiyi.com/',
  'video.qq.com': 'https://v.qq.com/',
  'v.qq.com': 'https://v.qq.com/',
  'mgtv.com': 'https://www.mgtv.com/',
  'bullet-ali.hitv.com': 'https://www.mgtv.com/',
  'bullet-ws.hitv.com': 'https://www.mgtv.com/',
  'bilibili.com': 'https://www.bilibili.com/',
  'youku.com': 'https://www.youku.com/'
}

/** 只允许已知平台，兼容服务只访问用户指定的来源。跳转时不转发签名。 */
export async function danmuRequest(
  url: string, signal: AbortSignal,
  service?: { origin: string; headers?: Record<string, string>; official?: boolean }
): Promise<RawResponse> {
  let target = new URL(url)
  for (let hop = 0; hop < 4; hop++) {
    signal.throwIfAborted()
    const host = target.hostname
    const site = Object.keys(sites).find(domain => host === domain || host.endsWith('.' + domain))
    const allowed = service
      ? target.origin === service.origin ||
        (service.official && target.protocol === 'https:' && /\.dandanplay\.(net|com)$/.test(host))
      : site && target.protocol === 'https:' && !target.port
    if (!allowed || target.username || target.password) throw new Error('弹幕服务地址不受支持')
    const res = await request(target.href, {
      signal, timeout: 7, redirect: 'manual', allowHttpError: true, maxBytes: 8 * 1024 * 1024,
      header: service ? (hop === 0 ? service.headers : undefined) : { Referer: sites[site!] }
    })
    if (res.ok) return res
    if (![301, 302, 303, 307, 308].includes(res.status) || !res.headers.location) {
      throw new Error('HTTP ' + res.status)
    }
    target = new URL(res.headers.location, target)
  }
  throw new Error('弹幕请求跳转过多')
}

export async function getBytes(url: string, signal: AbortSignal): Promise<Buffer> {
  return (await danmuRequest(url, signal)).buffer
}

export async function getText(url: string, signal: AbortSignal): Promise<string> {
  return decodeResponse(await danmuRequest(url, signal))
}

export async function getJson<T = any>(url: string, signal: AbortSignal): Promise<T> {
  return parseLooseJson<T>(await getText(url, signal))
}

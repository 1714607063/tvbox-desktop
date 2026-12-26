import { lookup } from 'node:dns'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { promisify } from 'node:util'
import { brotliDecompress, gunzip, inflate } from 'node:zlib'
import { decodeResponse, DEFAULT_UA, normalizeHeader } from './http'

const MAX_BYTES = 2 * 1024 * 1024
const MAX_REDIRECTS = 5
const NON_PUBLIC = 'JS 跨域请求仅允许访问公网地址'

// 仅跨域时检查。IPv4 排除特殊用途、私网、组播及保留段，IPv6 只接受普通全球单播。
// IPv4 映射地址、NAT64、链路本地和环回地址都在 2000::/3 之外。
const blocked = new BlockList()
for (const subnet of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
  '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/3', '2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20'
]) {
  const [ip, bits] = subnet.split('/')
  blocked.addSubnet(ip, Number(bits), isIP(ip) === 4 ? 'ipv4' : 'ipv6')
}
const unicast = new BlockList()
unicast.addSubnet('2000::', 3, 'ipv6')

function publicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !blocked.check(ip, 'ipv4')
  return isIP(ip) === 6 && unicast.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6')
}

// 在实际建立连接的 lookup 回调中筛选结果，避免安全检查后再次解析域名。
const publicLookup: LookupFunction = (hostname, options, done) => {
  lookup(hostname, { ...options, all: true }, (error, records) => {
    if (error) return done(error, [])
    const addresses = records.filter((entry) => publicAddress(entry.address))
    if (!addresses.length) return done(new Error(NON_PUBLIC), [])
    if (options.all) done(null, addresses)
    else done(null, addresses[0].address, addresses[0].family)
  })
}

type Headers = Record<string, string>
type Options = Record<string, unknown>

function fields(data: unknown): URLSearchParams {
  if (typeof data === 'string') return new URLSearchParams(data)
  const params = new URLSearchParams()
  if (data && typeof data === 'object') {
    for (const [name, value] of Object.entries(data)) {
      for (const v of Array.isArray(value) ? value : [value]) params.append(name, String(v ?? ''))
    }
  }
  return params
}

async function encodeBody(options: Options, headers: Headers): Promise<Buffer | undefined> {
  const data = options.body ?? options.data
  if (data == null) return undefined
  const type = String(options.postType ?? '').toLowerCase()
  if (type === 'form-data' || type === 'multipart/form-data') {
    const form = new FormData()
    for (const [key, value] of fields(data)) form.append(key, value)
    const encoded = new Response(form)
    headers['content-type'] = encoded.headers.get('content-type')!
    return Buffer.from(await encoded.arrayBuffer())
  }
  if (type === 'json' || /json/i.test(headers['content-type'])) {
    headers['content-type'] ??= 'application/json; charset=utf-8'
    return Buffer.from(typeof data === 'string' ? data : JSON.stringify(data))
  }
  if (data instanceof Uint8Array || (Array.isArray(data) && data.every(Number.isInteger))) {
    return Buffer.from(data)
  }
  headers['content-type'] ??= 'application/x-www-form-urlencoded; charset=utf-8'
  return Buffer.from(typeof data === 'string' ? data : fields(data).toString())
}

async function readBody(res: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of res) {
    length += chunk.length
    if (length > MAX_BYTES) throw new Error('JS 请求响应超过 2 MiB')
    chunks.push(chunk)
  }
  const data = Buffer.concat(chunks, length)
  if (!length) return data
  // 同时限制传输大小与解压后的大小。
  const options = { maxOutputLength: MAX_BYTES }
  switch (res.headers['content-encoding']?.toLowerCase()) {
    case 'gzip': return promisify(gunzip)(data, options)
    case 'deflate': return promisify(inflate)(data, options)
    case 'br': return promisify(brotliDecompress)(data, options)
    default: return data
  }
}

/** 桥接 JS req/http。脚本只接收可序列化的状态码、响应头和内容。 */
export async function jsRequest(
  base: string,
  url: string,
  options: unknown,
  signal: AbortSignal
): Promise<{ code: number; headers: Headers; content: string | number[] }> {
  if (typeof options === 'string' && options.trim()) options = JSON.parse(options)
  const opts = options && typeof options === 'object' ? options as Options : {}
  const origin = new URL(base).origin
  let target = new URL(url, base)
  let method = String(opts.method || 'GET').toUpperCase()
  if (!['GET', 'POST', 'HEAD'].includes(method)) throw new Error('JS 请求仅支持 GET、POST 和 HEAD')
  const headers: Headers = { 'user-agent': DEFAULT_UA, accept: '*/*' }
  for (const [name, value] of Object.entries(normalizeHeader(opts.headers ?? opts.header))) {
    headers[name.toLowerCase()] = value
  }
  headers['accept-encoding'] = 'gzip, deflate, br'
  const ms = Math.trunc(Math.min(30_000, Math.max(1, Number(opts.timeout) || 10_000)))
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms)])
  let body = method === 'POST' ? await encodeBody(opts, headers) : undefined
  if (body && body.length > MAX_BYTES) throw new Error('JS 请求正文超过 2 MiB')
  if (method === 'GET' && opts.data) {
    for (const [k, v] of fields(opts.data)) target.searchParams.append(k, v)
  }

  for (let hop = 0; ; hop++) {
    deadline.throwIfAborted()
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password) {
      throw new Error('JS 请求仅支持不含账号密码的 HTTP(S) 地址')
    }
    const crossOrigin = target.origin !== origin
    // Node 对 IP 字面量不会调用 lookup，需要单独检查。URL 已规范化 IPv4 简写。
    const host = target.hostname.replace(/^\[|\]$/g, '')
    if (crossOrigin && isIP(host) && !publicAddress(host)) throw new Error(NON_PUBLIC)
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = send(target, {
        method, headers, signal: deadline, agent: false,
        lookup: crossOrigin ? publicLookup : undefined
      }, resolve)
      req.on('error', reject)
      req.end(body)
    })
    const code = res.statusCode ?? 0
    const location = res.headers.location
    if (Number(opts.redirect ?? 1) !== 0 && location && [301, 302, 303, 307, 308].includes(code)) {
      res.destroy()
      if (hop >= MAX_REDIRECTS) throw new Error('JS 请求重定向次数过多')
      const next = new URL(location, target)
      if (target.origin !== next.origin) {
        delete headers.cookie
        delete headers.authorization
      }
      if (method === 'POST' && (code === 301 || code === 302 || code === 303)) {
        method = 'GET'
        body = undefined
        delete headers['content-type']
      }
      target = next
      continue
    }

    const received: Headers = {}
    for (const [key, value] of Object.entries(res.headers)) {
      if (value !== undefined) received[key] = Array.isArray(value) ? value.join(', ') : value
    }
    const buffer = await readBody(res).catch((error) => {
      // 已收到响应头后取消时，IncomingMessage 可能只给出 ECONNRESET。
      deadline.throwIfAborted()
      throw error
    })
    deadline.throwIfAborted()
    let content: string | number[]
    switch (Number(opts.buffer)) {
      case 1: content = Array.from(new Int8Array(buffer.buffer, buffer.byteOffset, buffer.length)); break
      case 2: content = buffer.toString('base64'); break
      case 3: content = Array.from(buffer); break
      default:
        content = decodeResponse({
          status: code, ok: code >= 200 && code < 300, headers: received, finalUrl: target.href, buffer
        }, typeof opts.encoding === 'string' ? opts.encoding : undefined)
    }
    return { code, headers: received, content }
  }
}

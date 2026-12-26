import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads'
import { createHash } from 'node:crypto'
import { getQuickJS } from 'quickjs-emscripten'
import { load } from 'cheerio'
import { DEFAULT_UA } from './http'

const port = parentPort!
const { api, key, ext, method, args, gate, deadline } = workerData

// 只阻塞当前工作线程，兼容同步 req 和异步 http，包括 await 之后的再次请求。
function request(url: string, options: string, module = false) {
  Atomics.store(gate, 0, 0)
  port.postMessage({ type: 'request', url, options, module })
  if (Atomics.wait(gate, 0, 0, Math.max(0, deadline - Date.now())) === 'timed-out') throw new Error('JS 请求超时')
  const reply = receiveMessageOnPort(port)?.message
  if (!reply?.response) throw new Error(reply?.error ?? 'JS 请求失败')
  return reply.response
}

function select(kind: string, html: string, rule: string, base: string): string {
  const $ = load(html, null, /^(?:body|html)(?:&&|$)/i.test(rule))
  const parts = rule.split('&&').filter(Boolean)
  const attribute = kind === 'pdfa' ? '' : parts.pop() ?? ''
  const nodes = parts.length ? $(parts.join(' ')) : $.root().children()
  if (kind === 'pdfa') return JSON.stringify(nodes.toArray().map((el) => $.html(el)))
  const node = nodes.first()
  if (/^text$/i.test(attribute)) return node.text().trim()
  if (/^html$/i.test(attribute)) return node.html() ?? ''
  const value = node.attr(attribute) ?? ''
  if (kind !== 'pd' || !value || !base) return value
  return new URL(value, base).href
}

// 所有跨边界值均为字符串。QuickJS 内无 Node、Electron、文件或进程接口。
const helpers = `
globalThis.console = { log(){}, info(){}, warn(){}, debug(){}, error(){} }
globalThis.req = (url, opts = {}) => {
  const result = JSON.parse(__request(String(url), JSON.stringify(opts)))
  if (opts?.buffer == 3) result.content = new Uint8Array(result.content)
  return result
}
globalThis.http = async (...args) => req(...args)
globalThis.pdfh = (html, rule) => __select('pdfh', html, rule, '')
globalThis.pdfa = (html, rule) => JSON.parse(__select('pdfa', html, rule, ''))
globalThis.pd = (html, rule, base) => __select('pd', html, rule, base || '')
globalThis.local = (() => {
  const data = new Map()
  return {
    get: (r, k) => data.get(JSON.stringify([r, k])) ?? '',
    set: (r, k, v) => data.set(JSON.stringify([r, k]), v),
    delete: (r, k) => data.delete(JSON.stringify([r, k]))
  }
})()
`

/** 新版 QuickJS 站点用 catvod 的 Spider 基类及完整方法名。 */
const catvod = `
export const local = globalThis.local
export const net = {
  req: globalThis.http,
  getUserAgent: () => ${JSON.stringify(DEFAULT_UA)},
  async json(url, options) {
    const response = await this.req(url, options)
    if (response.code < 200 || response.code >= 300) throw Error('HTTP ' + response.code)
    return JSON.parse(response.content)
  }
}
export class Spider {
  constructor() { this.net = net; this.local = local }
  page(list, pg, limit, total) {
    const page = Number(pg) || 1
    const pagecount = total == null ? page + (list.length >= limit ? 1 : 0) : Math.ceil(total / limit)
    return { list, page, limit, pagecount, total }
  }
}
export default Spider
`

async function run(): Promise<string> {
  const vm = (await getQuickJS()).newContext()
  const runtime = vm.runtime
  runtime.setMemoryLimit(32 * 1024 * 1024)
  runtime.setMaxStackSize(512 * 1024)
  runtime.setInterruptHandler(() => Date.now() >= deadline)
  let result = ''
  let error = ''
  try {
    const expose = (name: string, fn: (...args: string[]) => string): void => {
      vm.newFunction(name, (...handles) => {
        const values = handles.map((h) => vm.getString(h))
        return vm.newString(fn(...values))
      }).consume((handle) => vm.setProp(vm.global, name, handle))
    }
    expose('__request', (url, opts) => JSON.stringify(request(url, opts)))
    expose('__select', select)
    expose('joinUrl', (base, ref) => new URL(ref, base).href)
    expose('atob', (str) => Buffer.from(str, 'base64').toString('latin1'))
    expose('btoa', (str) => Buffer.from(str, 'latin1').toString('base64'))
    expose('md5X', (str) => createHash('md5').update(str).digest('hex'))
    expose('__finish', (data, reason) => {
      result = data
      error = reason
      return ''
    })
    runtime.setModuleLoader((url) => {
      if (url === 'catvod') return catvod
      const response = request(url, '{}', true)
      if (response.code !== 200) throw new Error('JS 模块 HTTP ' + response.code)
      let code = String(response.content)
      if (url === api) {
        code += '\nexport const __legacyFactory = typeof __jsEvalReturn === "function" ? __jsEvalReturn : null'
      }
      return code
    }, (base, name) => {
      if (name === 'catvod') return name
      const target = new URL(name, base)
      if (target.protocol === 'file:' && !base.startsWith('file:')) throw new Error('远程脚本不能导入磁盘模块')
      return target.href
    })
    vm.unwrapResult(vm.evalCode(helpers)).dispose()
    // 把参数作为 JSON 数据传入，脚本入口始终是 VM 的模块加载器。
    const input = JSON.stringify({ key, ext, method, args })
    const loader = `
      import * as mod from ${JSON.stringify(api)}
      const { key, ext, method, args } = JSON.parse(${JSON.stringify(input)})
      async function invoke() {
        const factory = mod.__jsEvalReturn || mod.__legacyFactory
        const entry = mod.default
        const isClass = typeof entry === 'function' && /^class\\b/.test(Function.prototype.toString.call(entry))
        const source = factory ? await factory() : isClass ? new entry() :
          typeof entry === 'function' ? await entry() : entry || mod
        const names = { home: 'homeContent', homeVod: 'homeVideoContent', category: 'categoryContent',
          detail: 'detailContent', search: 'searchContent', play: 'playerContent' }
        const full = isClass || Object.values(names).some(name => typeof source[name] === 'function')
        let config = ext ?? ''
        if (!full && typeof config === 'string' && ['{', '['].includes(config.trim()[0])) {
          try { config = JSON.parse(config) } catch {}
        }
        if (factory) globalThis.req = async (...args) => originalReq(...args)
        await source.init?.(factory ? { stype: 3, skey: key, ext: config } : config)
        const homeFn = source.homeContent ?? source.home
        if (method === 'home') return homeFn?.call(source, true) ?? { class: [] }
        if (method === 'homeVod') {
          const home = await homeFn?.call(source, true)
          const rec = await (source.homeVideoContent ?? source.homeVod)?.call(source)
          const data = typeof rec === 'string' && rec ? JSON.parse(rec) : rec
          return data?.list?.length ? data : home || data
        }
        if (typeof source[names[method]] === 'function') {
          if (method === 'detail') args[0] = [args[0]]
          if (method === 'search') args[2] = String(args[2])
          if (method === 'category') args[1] = String(args[1])
          return source[names[method]](...args)
        }
        if (method === 'play' && !source.play) return { url: args[1], parse: 0 }
        if (typeof source[method] !== 'function') throw Error('此 JS 站点缺少 ' + method + ' 方法')
        return source[method](...args)
      }
      const originalReq = globalThis.req
      invoke().then(value => __finish(typeof value === 'string' ? value : JSON.stringify(value) || '', ''))
        .catch(err => __finish('', String(err)))
    `
    vm.unwrapResult(vm.evalCode(loader, new URL('/__desktop_entry__.js', api).href, { type: 'module' })).dispose()
    while (runtime.hasPendingJob()) {
      if (Date.now() >= deadline) throw new Error('JS 站点执行超时')
      const jobs = runtime.executePendingJobs(64)
      if (jobs.error) {
        const message = vm.dump(jobs.error)
        jobs.error.dispose()
        throw new Error(String(message?.message ?? message))
      }
    }
    if (error) throw new Error(error)
    if (!result) throw new Error('JS 站点未返回结果，可能依赖未支持的异步 API')
    if (result.length > 4 * 1024 * 1024) throw new Error('JS 站点返回内容过大')
    return result
  } finally {
    vm.dispose()
  }
}

run().then(
  (result) => port.postMessage({ type: 'result', result }),
  (err) => port.postMessage({ type: 'result', error: String(err?.message ?? err) })
)

// node scripts/test-update-proxy.mjs。使用模拟 Chromium 和 GitHub 响应，离线验证代理选择。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/main/services/updateDownload.ts', import.meta.url))],
  alias: { '@shared': fileURLToPath(new URL('../src/shared', import.meta.url)) },
  platform: 'node', format: 'esm', bundle: true, write: false,
  footer: { js: '//# sourceURL=update-proxy-test.bundle.mjs' }
})
const { downloadUpdate } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const hosts = ['gh-proxy.com', 'gh.acmsz.top', 'gh.qfmc0721.cc.cd', 'pull.525301.xyz', 'github-proxy.memory-echoes.cn']
const bytes = Buffer.alloc(2 * 1024 * 1024)
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251
bytes.write('MZ')
const asset = {
  name: 'TVBox Desktop-1.0.0-x64.exe', kind: 'exe', size: bytes.length,
  url: 'https://github.com/1714607063/tvbox-desktop/releases/download/prod/TVBox%20Desktop-1.0.0-x64.exe',
  sha256: createHash('sha256').update(bytes).digest('hex')
}
const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.length) }

async function setup(t, reply) {
  const dir = await mkdtemp(join(tmpdir(), 'tvbox-proxy-test-'))
  const controller = new AbortController()
  const requests = [], routes = [], official = []
  t.after(async () => {
    controller.abort()
    await rm(dir, { recursive: true, force: true })
  })
  t.mock.method(globalThis, 'fetch', async url => {
    official.push(String(url))
    return new Response(bytes, { headers })
  })
  async function proxyFetch(url, options) {
    requests.push({ url: String(url), options })
    return reply(new URL(url).hostname, options.signal)
  }
  const start = () => downloadUpdate(asset, dir, controller.signal, (_percent, _speed, route) => {
    if (route && route !== routes.at(-1)) routes.push(route)
  }, proxyFetch)
  return { dir, controller, start, requests, routes, official }
}

test('五条代理并行测速，优先选择实际吞吐高的线路，保留已读数据并取消其余请求', async t => {
  const firstBytes = []
  const winner = hosts[4]
  const { start, requests, routes, official } = await setup(t, (host, signal) => {
    const fast = host === winner
    let offset = 0
    return new Response(new ReadableStream({
      async pull(stream) {
        // 慢线路立即给首块，快线路首块较晚到达，后续每次传输的数据多得多。
        const wait = fast ? (offset ? 4 : 40) : (offset ? 60 : 0)
        if (wait) await delay(wait, undefined, { signal })
        if (!offset) firstBytes.push(host)
        const end = Math.min(bytes.length, offset + (fast ? 128 : 4) * 1024)
        stream.enqueue(bytes.subarray(offset, end))
        offset = end
        if (offset === bytes.length) stream.close()
      }
    }, { highWaterMark: 0 }), { headers })
  })
  const file = await start()
  assert.notEqual(firstBytes[0], winner)
  assert.deepEqual(requests.map(r => r.url).sort(), hosts.map(host => 'https://' + host + '/' + asset.url).sort())
  for (const { url, options } of requests) {
    assert.equal(options.method ?? 'GET', 'GET')
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'manual')
    assert.equal(new Headers(options.headers).has('range'), false)
    if (new URL(url).hostname !== winner) assert.ok(options.signal.aborted)
  }
  assert.deepEqual(routes, ['测速中', winner])
  assert.deepEqual(official, [])
  assert.ok((await readFile(file)).equals(bytes))
})

test('拒绝重定向、错误页、错误长度和异常响应，剩余可用代理继续下载', async t => {
  const { start, requests, routes, official } = await setup(t, host => {
    if (host === hosts[0]) return Response.redirect('https://example.invalid/download')
    if (host === hosts[1]) return new Response('<html>请稍后重试</html>', { headers: { 'Content-Type': 'text/html' } })
    if (host === hosts[2]) return new Response(bytes, { headers: { ...headers, 'Content-Length': '42' } })
    if (host === hosts[3]) throw new TypeError('网络不可达')
    return new Response(bytes, { headers })
  })
  const file = await start()
  assert.equal(requests.length, hosts.length)
  assert.deepEqual(routes, ['测速中', hosts[4]])
  assert.deepEqual(official, [])
  assert.ok((await readFile(file)).equals(bytes))
})

test('测速窗口结束时按实际收到的字节数选出代理，接着读取在途数据', { timeout: 4000 }, async t => {
  // 模拟首次截止时刻。已收到正文的连接会调用 refresh()，其空闲超时应推迟。
  const deadlines = new Set()
  const realTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = realTimeout(fn, ms, ...args)
    if (ms === 6000) {
      deadlines.add(fn)
      t.mock.method(timer, 'refresh', () => { deadlines.delete(fn); return timer })
    }
    return timer
  })
  const ready = Promise.withResolvers()
  const streams = new Map()
  const { start, routes, official } = await setup(t, host => {
    if (host !== hosts[0] && host !== hosts[3]) return new Response(null, { status: 503 })
    return new Response(new ReadableStream({
      start(controller) {
        streams.set(host, controller)
        if (streams.size === 2) ready.resolve()
      }
    }), { headers })
  })
  const pending = start()
  await ready.promise
  const size = 128 * 1024
  streams.get(hosts[0]).enqueue(bytes.subarray(0, 4096))
  const fast = streams.get(hosts[3])
  fast.enqueue(bytes.subarray(0, size))
  await setImmediate()
  for (const expire of deadlines) expire()
  await setImmediate()
  fast.enqueue(bytes.subarray(size))
  fast.close()
  const file = await pending
  assert.deepEqual(routes, ['测速中', hosts[3]])
  assert.deepEqual(official, [])
  assert.ok((await readFile(file)).equals(bytes))
})

test('代理全部失败后仅向 GitHub 请求一次原始附件', async t => {
  const { start, requests, routes, official } = await setup(t, () => new Response(null, { status: 503 }))
  const file = await start()
  assert.equal(requests.length, hosts.length)
  assert.deepEqual(routes, ['测速中', 'GitHub 官方'])
  assert.deepEqual(official, [asset.url])
  assert.ok((await readFile(file)).equals(bytes))
})

test('测速期间取消会中止所有代理，不回退官方也不残留临时文件', async t => {
  const { start, requests, dir, controller, official } = await setup(t, (_host, signal) => {
    if (requests.length === hosts.length) queueMicrotask(() => controller.abort())
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  const guard = setTimeout(() => controller.abort(), 3000)
  t.after(() => clearTimeout(guard))
  await assert.rejects(start(), { name: 'AbortError' })
  assert.equal(requests.length, hosts.length)
  assert.ok(requests.every(r => r.options.signal.aborted))
  assert.deepEqual(official, [])
  assert.deepEqual(await readdir(dir), [])
})

test('代理文件长度正确但摘要不符时改从官方重下，只保留校验通过的文件', async t => {
  const bad = Buffer.from(bytes)
  bad[bad.length - 1] ^= 1
  const { start, routes, official } = await setup(t, host =>
    host === hosts[2] ? new Response(bad, { headers }) : new Response(null, { status: 403 }))
  const file = await start()
  assert.deepEqual(routes, ['测速中', hosts[2], 'GitHub 官方'])
  assert.deepEqual(official, [asset.url])
  assert.deepEqual(await readdir(dirname(file)), [asset.name])
  assert.ok((await readFile(file)).equals(bytes))
})

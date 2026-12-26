// node scripts/test-update-download.mjs，仅用模拟响应和独立临时目录。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/main/services/update.ts', import.meta.url))],
  alias: { '@shared': fileURLToPath(new URL('../src/shared', import.meta.url)) },
  platform: 'node', format: 'esm', bundle: true, write: false,
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')' },
  footer: { js: '//# sourceURL=update-download-test.bundle.mjs' }
})
const { downloadUpdate } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const content = Buffer.from([0x50, 0x4b, 0, 1, 2, 3, 4, 0xff])
const name = 'TVBox.Desktop-0.10.0-x64.zip'
const asset = {
  kind: 'zip', name, size: content.length,
  url: 'https://github.com/1714607063/tvbox-desktop/releases/download/v0.10.0/' + name,
  sha256: createHash('sha256').update(content).digest('hex')
}
const proxyUrl = 'https://gh-proxy.com/' + asset.url
const requestUrls = () => fetch.mock.calls.map(call => String(call.arguments[0]))

function chunks() {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(content.subarray(0, 4))
      controller.enqueue(content.subarray(4))
      controller.close()
    }
  }))
}

async function setup(t, fetchMock = chunks, withProxy = false) {
  t.mock.method(globalThis, 'fetch', fetchMock)
  const dir = await mkdtemp(join(tmpdir(), 'tvbox-update-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const controller = new AbortController()
  // 本文件分别模拟官方和单个代理，五路竞速由 test-update-proxy.mjs 覆盖。
  const request = async (url, init) => withProxy && url.host === 'gh-proxy.com'
    ? fetch(url, init) : new Response(null, { status: 502 })
  const download = (file = asset, progress = () => {}) => downloadUpdate(file, dir, controller.signal,
    (n, speed, route) => { if (n > 0) progress(n, speed, route) }, request)
  return { dir, controller, download }
}
const setupProxy = (t, mock) => setup(t, mock, true)

test('跟随 GitHub 附件跳转，分块写入并校验，完成后只留下正式文件', async t => {
  const cdn = 'https://release-assets.githubusercontent.com/test.zip'
  const { dir, download } = await setup(t, (url, options) => {
    assert.equal(options.redirect, 'manual')
    if (String(url) === asset.url) return Response.redirect(cdn)
    assert.equal(String(url), cdn)
    return chunks()
  })
  const progress = []
  const file = await download(asset, value => progress.push(value))
  assert.equal(dirname(dirname(file)), dir)
  assert.equal(basename(file), name)
  assert.deepEqual(await readFile(file), content)
  assert.deepEqual(await readdir(dirname(file)), [name])
  assert.equal(progress[0], 50)
  assert.ok(progress.at(-1) > 50 && progress.at(-1) <= 100)
})

for (const [reason, patch] of [
  ['SHA-256 不匹配', { sha256: '00'.repeat(32) }],
  ['内容截断', { size: content.length + 1 }],
  ['超出声明大小', { size: content.length - 1 }]
]) {
  test(reason + '时拒绝文件并清理临时目录', async t => {
    const { dir, download } = await setup(t)
    await assert.rejects(download({ ...asset, ...patch }), /校验失败|大小异常/)
    assert.deepEqual(await readdir(dir), [])
  })
}

test('拒绝跳转到外站且不向外站发送请求', async t => {
  const { dir, download } = await setup(t, () => Response.redirect('https://github.com.example.invalid/pkg'))
  await assert.rejects(download(), /下载地址/)
  assert.deepEqual(requestUrls(), [asset.url])
  assert.deepEqual(await readdir(dir), [])
})

test('第一块写入后取消下载，清理临时文件', async t => {
  const { dir, controller, download } = await setup(t)
  await assert.rejects(download(asset, () => controller.abort()), { name: 'AbortError' })
  assert.deepEqual(await readdir(dir), [])
})

// 末段刻意不对齐，内容随位置变化，错序写入、重叠和漏字节都能被校验发现。
const MiB = 1024 * 1024
const packageBytes = Buffer.alloc(11 * MiB + 137)
for (let i = 0; i < packageBytes.length; i++) packageBytes[i] = i % 251
const large = { ...asset, size: packageBytes.length, sha256: createHash('sha256').update(packageBytes).digest('hex') }

function rangeOf({ headers }) {
  const range = new Headers(headers).get('range')
  assert.match(range, /^bytes=\d+-\d+$/)
  const [start, end] = range.slice(6).split('-').map(Number)
  assert.ok(start <= end && end < large.size && end - start < 4 * MiB)
  return { start, end }
}

function partial({ start, end }, body = packageBytes.subarray(start, end + 1)) {
  return new Response(body, {
    status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${large.size}` }
  })
}

function checkProgress(values) {
  assert.ok(values.length >= 4)
  assert.ok(values.every((n, i) => n >= (values[i - 1] ?? 0) && n < 100))
  assert.equal(values.at(-1), 99)
}

test('四段并行，CDN 乱序返回后内容按偏移合并、进度单调且没有重复下载', async t => {
  const cdn = 'https://release-assets.githubusercontent.com/update.zip'
  const pending = [], progress = []
  const { download, controller } = await setup(t, (url, options) => {
    const range = rangeOf(options)
    if (String(url) === asset.url) return Response.redirect(cdn)
    assert.equal(String(url), cdn)
    return partial(range, new ReadableStream({
      start(stream) {
        pending.push({ ...range, stream })
        // 所有请求均已发出才反向释放响应体，验证首段不会阻塞其余连接。
        if (pending.length === 4) {
          for (const { stream, start, end } of [...pending].reverse()) {
            stream.enqueue(packageBytes.subarray(start, end + 1))
            stream.close()
          }
        }
      }
    }))
  })
  const guard = setTimeout(() => controller.abort(), 5000)
  t.after(() => clearTimeout(guard))
  const file = await download(large, n => progress.push(n))
  assert.equal(fetch.mock.callCount(), 5) // 一次跳转，四次实际分段请求
  assert.equal(pending.length, 4)
  let offset = 0
  for (const { start, end } of pending) {
    assert.equal(start, offset)
    offset = end + 1
  }
  assert.equal(offset, large.size)
  assert.ok((await readFile(file)).equals(packageBytes))
  checkProgress(progress)
})

test('服务器忽略 Range 时沿用首次 200 整包响应', async t => {
  const { download } = await setup(t, (_url, options) => {
    assert.equal(rangeOf(options).start, 0)
    return new Response(packageBytes)
  })
  const file = await download(large)
  assert.equal(fetch.mock.callCount(), 1)
  assert.ok((await readFile(file)).equals(packageBytes))
})

test('主站连接失败时改用同一仓库的附件 API，复用官方 CDN 并保留分段范围', async t => {
  const urls = []
  const cdn = 'https://release-assets.githubusercontent.com/asset.zip'
  const { download } = await setup(t, (url, options) => {
    urls.push(String(url))
    const range = rangeOf(options)
    if (String(url) === large.url) throw new TypeError('fetch failed')
    if (url.host === 'api.github.com') {
      assert.equal(String(url), 'https://api.github.com/repos/1714607063/tvbox-desktop/releases/assets/4321')
      assert.equal(new Headers(options.headers).get('accept'), 'application/octet-stream')
      assert.equal(range.start, 0)
      return Response.redirect(cdn)
    }
    assert.equal(String(url), cdn)
    return partial(range)
  })
  const file = await download({ ...large, id: 4321 })
  assert.equal(urls.length, 6)
  assert.equal(urls[0], large.url)
  assert.ok((await readFile(file)).equals(packageBytes))
})

test('临时链接过期后重新请求发布地址，只重试被拒绝的区间', async t => {
  const cdn = 'https://release-assets.githubusercontent.com/asset.zip?sig='
  let redirects = 0, expired
  const { download } = await setup(t, (url, options) => {
    if (String(url) === large.url) return Response.redirect(cdn + ++redirects)
    const range = rangeOf(options)
    if (String(url) === cdn + '1' && range.start && !expired) {
      expired = range
      return new Response(null, { status: 403 })
    }
    if (String(url) === cdn + '2') assert.deepEqual(range, expired)
    return partial(range)
  })
  const file = await download(large)
  assert.equal(redirects, 2)
  assert.equal(fetch.mock.callCount(), 7)
  assert.ok((await readFile(file)).equals(packageBytes))
})

test('回退官方后，一条连接明显慢于其它连接时只补传该段剩余的内容', async t => {
  const timers = [], ranges = []
  const realTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 12000) timers.push(fn)
    return realTimeout(fn, ms, ...args)
  })
  const received = 128 * 1024
  const { controller, download } = await setup(t, (url, options) => {
    const range = rangeOf(options)
    ranges.push(range)
    if (range.start !== 0) return partial(range)
    return partial(range, new ReadableStream({
      start(stream) { stream.enqueue(packageBytes.subarray(0, received)) }
    }))
  })
  const guard = setTimeout(() => controller.abort(), 5000)
  t.after(() => clearTimeout(guard))
  // 其它三段共占约 75%，加上慢连接的 128 KiB 后才达到 76%。
  let fired = false
  const file = await download(large, n => {
    if (n >= 76 && !fired) {
      fired = true
      timers[0]()
    }
  })
  assert.equal(ranges.length, 5)
  assert.deepEqual(ranges.at(-1), { start: received, end: ranges[0].end })
  assert.ok((await readFile(file)).equals(packageBytes))
})

test('多轮分段调度不超过四路，速度按实际写入的字节数计算', async t => {
  const bytes = Buffer.alloc(21 * MiB + 250, 0x37)
  const big = { ...asset, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
  let active = 0, peak = 0
  const started = Promise.withResolvers()
  const firstFour = new Set()
  let now = 0
  const speeds = []
  t.mock.method(performance, 'now', () => now)
  const { download, controller } = await setup(t, async (_url, options) => {
    const [start, end] = new Headers(options.headers).get('range').slice(6).split('-').map(Number)
    peak = Math.max(++active, peak)
    firstFour.add(start)
    if (firstFour.size === 4) started.resolve()
    // 探测请求返回之后再开其余连接，在响应体处同步，避免受文件打开顺序影响。
    const stream = new ReadableStream({
      async pull(controller) {
        await started.promise
        now = 1000
        controller.enqueue(bytes.subarray(start, end + 1))
        controller.close()
        active--
      }
    })
    return new Response(stream, { status: 206, headers: {
      'Content-Range': `bytes ${start}-${end}/${bytes.length}`
    } })
  })
  const guard = setTimeout(() => controller.abort(), 5000)
  t.after(() => clearTimeout(guard))
  const file = await download(big, (n, speed) => speeds.push(speed))
  assert.equal(peak, 4)
  assert.equal(speeds[0], 4 * MiB)
  assert.equal(fetch.mock.callCount(), 6)
  assert.ok((await readFile(file)).equals(bytes))
})

test('分段中断后只从已写入位置重连，保留其它分段和进度', async t => {
  const ranges = [], progress = [], received = 512 * 1024 + 3
  const { download } = await setup(t, (_url, options) => {
    const range = rangeOf(options)
    ranges.push(range)
    if (ranges.length !== 1) return partial(range)
    let sent = false
    return partial(range, new ReadableStream({
      pull(stream) {
        if (sent) return stream.error(new Error('模拟断线'))
        sent = true
        stream.enqueue(packageBytes.subarray(0, received))
      }
    }, { highWaterMark: 0 }))
  })
  const file = await download(large, n => progress.push(n))
  assert.equal(ranges.length, 5)
  assert.deepEqual(ranges.filter(r => r.end === ranges[0].end).map(r => r.start), [0, received])
  assert.ok((await readFile(file)).equals(packageBytes))
  checkProgress(progress)
})

test('代理失效后官方分段连续中断最多重试两次，失败后清理临时目录', async t => {
  const { dir, download } = await setup(t, () => new Response(null, { status: 503 }))
  await assert.rejects(download(large), /503/)
  assert.deepEqual(requestUrls(), [large.url, large.url, large.url])
  assert.deepEqual(await readdir(dir), [])
})

test('拒绝 Content-Range 错位的响应并清理临时目录', async t => {
  const { dir, download } = await setup(t, (_url, options) => {
    const { start, end } = rangeOf(options)
    return partial({ start: start + 1, end: end + 1 }, packageBytes.subarray(start, end + 1))
  })
  await assert.rejects(download(large), /范围异常/)
  assert.deepEqual(await readdir(dir), [])
})

test('并行传输取消后中止其它读取并清理临时目录', async t => {
  const signals = []
  let reported = false
  const { dir, controller, download } = await setup(t, (_url, options) => {
    signals.push(options.signal)
    const range = rangeOf(options)
    return signals.length === 4 ? partial(range) : partial(range, new ReadableStream())
  })
  const guard = setTimeout(() => controller.abort(), 5000)
  t.after(() => clearTimeout(guard))
  await assert.rejects(download(large, () => { reported = true; controller.abort() }), { name: 'AbortError' })
  assert.equal(reported, true)
  assert.equal(signals.length, 4)
  assert.ok(signals.every(s => s.aborted))
  assert.deepEqual(await readdir(dir), [])
})

test('分段长度全部正确但摘要不符时不保留安装包', async t => {
  const { dir, download } = await setup(t, (_url, options) => partial(rangeOf(options)))
  await assert.rejects(download({ ...large, sha256: '00'.repeat(32) }), /校验失败/)
  assert.deepEqual(await readdir(dir), [])
})

// 使用含空格的文件名检查完整的 GitHub 地址不会被二次编码。
const exeContent = Buffer.from([0x4d, 0x5a, 0, 1, 2, 3, 4, 5])
const exeAsset = {
  ...asset, id: 123, kind: 'exe', name: 'TVBox Desktop-0.10.0-x64.exe', size: exeContent.length,
  url: 'https://github.com/1714607063/tvbox-desktop/releases/download/prod/TVBox%20Desktop-0.10.0-x64.exe',
  sha256: createHash('sha256').update(exeContent).digest('hex')
}
const proxyExe = 'https://gh-proxy.com/' + exeAsset.url

test('不将外部地址、非本项目附件或带有签名参数的地址转发到代理', async t => {
  const { dir, download } = await setupProxy(t, chunks)
  for (const url of [proxyExe, 'https://github.com/other/repo/releases/download/v1/test.exe',
    'https://example.invalid/test.exe', exeAsset.url + '?sig=private']) {
    await assert.rejects(download({ ...exeAsset, url }), /下载地址/)
  }
  assert.deepEqual(requestUrls(), [])
  assert.deepEqual(await readdir(dir), [])
})

test('EXE 只在完整的 GitHub 地址前加 gh-proxy.com 前缀，代理成功时不请求官方', async t => {
  const { download } = await setupProxy(t, () => new Response(exeContent))
  const file = await download(exeAsset)
  assert.deepEqual(requestUrls(), [proxyExe])
  assert.equal(basename(file), exeAsset.name)
  assert.deepEqual(await readFile(file), exeContent)
})

for (const [reason, fail] of [
  ['网络中断', () => { throw new TypeError('fetch failed') }],
  ['HTTP 403', () => new Response(null, { status: 403 })],
  ['HTTP 503', () => new Response(null, { status: 503 })],
  ['重定向到外部站点', () => Response.redirect('https://example.invalid/app.exe')],
  ['返回 HTML', () => new Response('<html>请稍后重试</html>', { headers: { 'Content-Type': 'text/html' } })],
  ['整包响应中途截断', () => new Response(exeContent.subarray(0, 3))],
  ['声明了错误的文件大小', () => new Response(exeContent, { headers: { 'Content-Length': '500' } })],
  ['返回同样大小但摘要错误的文件', () => new Response(Buffer.alloc(exeContent.length, 7))]
]) {
  test('代理' + reason + '时改用官方 EXE，完成后只保留校验通过的文件', async t => {
    const { download } = await setupProxy(t, url => String(url) === proxyExe ? fail() : new Response(exeContent))
    const file = await download(exeAsset)
    assert.deepEqual(requestUrls(), [proxyExe, exeAsset.url])
    assert.deepEqual(await readFile(file), exeContent)
    assert.deepEqual(await readdir(dirname(file)), [exeAsset.name])
  })
}

test('代理连续 6 秒没有数据时中止请求并使用官方地址', async t => {
  const realTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => realTimeout(fn, ms === 6_000 ? 10 : ms, ...args))
  let cancelled = false
  const { download, controller } = await setupProxy(t, url => {
    if (String(url) === proxyExe) return new Response(new ReadableStream({ cancel() { cancelled = true } }))
    return new Response(exeContent)
  })
  const guard = setTimeout(() => controller.abort(), 3000)
  t.after(() => clearTimeout(guard))
  const file = await download(exeAsset)
  assert.equal(cancelled, true)
  assert.deepEqual(requestUrls(), [proxyExe, exeAsset.url])
  assert.deepEqual(await readFile(file), exeContent)
})

test('代理意外返回 206 局部响应时改用官方，从第一段开始且不再访问代理', async t => {
  const { download } = await setupProxy(t, (url, options) => {
    if (String(url) === proxyUrl) return partial({ start: 1, end: 999 })
    return partial(rangeOf(options))
  })
  const file = await download(large)
  assert.deepEqual(requestUrls(), [proxyUrl, ...Array(4).fill(large.url)])
  assert.ok((await readFile(file)).equals(packageBytes))
})

for (const ranged of [true, false]) {
  test('代理测速胜出后断流，官方' + (ranged ? '只补传剩余字节' : '只支持整包时沿用首次 200 响应'), async t => {
    const ranges = []
    const received = 768 * 1024 + 7
    const bytes = Buffer.from(packageBytes)
    bytes.write('PK')
    const fileInfo = { ...large, sha256: createHash('sha256').update(bytes).digest('hex') }
    const { download } = await setupProxy(t, (url, options) => {
      if (String(url) === proxyUrl) return new Response(bytes.subarray(0, received))
      const range = rangeOf(options)
      ranges.push(range)
      return ranged ? partial(range, bytes.subarray(range.start, range.end + 1)) : new Response(bytes)
    })
    const file = await download(fileInfo)
    assert.equal(requestUrls()[0], proxyUrl)
    assert.ok(requestUrls().slice(1).every(url => url === large.url))
    assert.equal(ranges[0].start, received)
    if (ranged) {
      let next = received
      for (const { start, end } of ranges.sort((a, b) => a.start - b.start)) {
        assert.equal(start, next)
        next = end + 1
      }
      assert.equal(next, bytes.length)
    } else assert.equal(ranges.length, 1)
    assert.ok((await readFile(file)).equals(bytes))
  })
}

test('代理下载时用户取消，清理临时文件且不发起官方请求', async t => {
  const { dir, controller, download } = await setupProxy(t, () => new Response(exeContent))
  await assert.rejects(download(exeAsset, () => controller.abort()), { name: 'AbortError' })
  assert.deepEqual(requestUrls(), [proxyExe])
  assert.deepEqual(await readdir(dir), [])
})

/** node scripts/js-http-test.mjs。仅使用动态端口上的本地 HTTP 桩，不需要 Electron。 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { buildSync } from 'esbuild'

const max = 2 * 1024 * 1024
const big = Buffer.alloc(max + 1, 0x78)
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const target = new URL(req.url, 'http://stub.test')
  const redirect = (location, status = 302) => {
    res.writeHead(status, { location })
    res.end('moved')
  }
  switch (target.pathname) {
    case '/private': return redirect('http://localhost:' + server.address().port + '/echo')
    case '/cross': return redirect('https://other.test/echo')
    case '/loop': return redirect('/loop')
    case '/redirect': return redirect('/echo')
    case '/repeat': return redirect('/echo', 307)
    case '/file': return redirect('file:///example')
    case '/bytes': return res.end(Buffer.from([0, 255, 127, 128]))
    case '/large': return res.end(big)
    case '/gzip-large':
    case '/gzip':
      res.setHeader('content-encoding', 'gzip')
      return res.end(gzipSync(target.pathname === '/gzip' ? '你好' : big))
    case '/gbk':
      res.setHeader('content-type', 'text/plain; charset=gbk')
      return res.end(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))
    case '/timeout': return
    case '/hang': return res.write('begin')
    case '/err':
      res.statusCode = 418
      return res.end('teapot')
    default:
      res.end(JSON.stringify({
        method: req.method, path: target.pathname, params: Object.fromEntries(target.searchParams),
        headers: req.headers, body: Buffer.concat(chunks).toString()
      }))
  }
})

// 仅编译仓库内的桥接代码。把模拟的跨域 HTTPS 请求送回桩服务，
// 即使 IP 校验回归，也不允许测试连接外部网络。
function bridge(base) {
  const { outputFiles } = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/main/services/jsHttp.ts', import.meta.url))],
    bundle: true, packages: 'external', platform: 'node', format: 'cjs', write: false
  })
  const require = createRequire(import.meta.url)
  function stubRequire(id) {
    if (id === 'node:https') return {
      request(url, ...args) {
        assert.equal(url.hostname, 'other.test')
        return request(new URL(url.pathname, base), ...args)
      }
    }
    if (id === 'node:http') return {
      request(url, ...args) {
        assert.ok(url.hostname === '127.0.0.1' || url.hostname === 'localhost')
        assert.equal(url.port, base.port)
        return request(url, ...args)
      }
    }
    return require(id)
  }
  const mod = { exports: {} }
  Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, stubRequire)
  return mod.exports.jsRequest
}

await test('JS 站点 HTTP 请求桥', async (t) => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const base = new URL('http://127.0.0.1:' + server.address().port + '/folder/main.js')
  const jsRequest = bridge(base)
  const req = (url, opts = {}, signal = new AbortController().signal) =>
    jsRequest(base.href, url, { timeout: 2000, ...opts }, signal)
  const echo = async (...args) => JSON.parse((await req(...args)).content)
  const post = { method: 'post', data: { name: '天空 A++&=123', n: 2 } }

  await t.test('相对地址、请求头、查询参数以及 POST 编码', async () => {
    const rel = await echo('child?foo=bar', {
      headers: { UA: 'agent-test', Host: 'other.test' }, data: { key: '文件&=+' }
    })
    assert.equal(rel.path, '/folder/child')
    assert.equal(rel.headers['user-agent'], 'agent-test')
    assert.equal(rel.headers.host, base.host)
    assert.deepEqual(rel.params, { foo: 'bar', key: '文件&=+' })
    assert.deepEqual(JSON.parse((await echo('/echo', { ...post, postType: 'json' })).body), post.data)
    const form = await echo('/echo', { ...post, postType: 'form' })
    assert.equal(new URLSearchParams(form.body).get('name'), post.data.name)
    const multi = await echo('/echo', { ...post, postType: 'form-data' })
    assert.match(multi.headers['content-type'], /^multipart\/form-data; boundary=/)
    assert.ok(multi.body.includes(post.data.name))
    assert.equal((await echo('/echo', { method: 'POST', body: 'raw text' })).body, 'raw text')
  })

  await t.test('重定向遵守开关，跨域不发送 Cookie 和 Authorization', async () => {
    const opts = { ...post, headers: { cooKIE: 'x=1', AUTHORIZATION: 'test' } }
    const same = await echo('/redirect', opts)
    assert.equal(same.method, 'GET')
    assert.equal(same.headers.cookie, 'x=1')
    assert.equal(same.headers.authorization, 'test')
    assert.equal((await echo('/repeat', opts)).method, 'POST')
    const cross = await echo('/cross', opts)
    assert.equal(cross.headers.cookie, undefined)
    assert.equal(cross.headers.authorization, undefined)
    const manual = await req('/redirect', { redirect: 0 })
    assert.equal(manual.code, 302)
    assert.equal(manual.headers.location, '/echo')
    await assert.rejects(req('/loop'), /重定向/)
  })

  await t.test('保留非 2xx 响应、编码、解压和二进制模式', async () => {
    const err = await req('/err')
    assert.equal(err.code, 418)
    assert.equal(err.content, 'teapot')
    assert.deepEqual((await req('/bytes', { buffer: 1 })).content, [0, -1, 127, -128])
    assert.equal((await req('/bytes', { buffer: 2 })).content, 'AP9/gA==')
    assert.deepEqual((await req('/bytes', { buffer: 3 })).content, [0, 255, 127, 128])
    assert.equal((await req('/gbk')).content, '中文')
    assert.equal((await req('/gzip')).content, '你好')
  })

  await t.test('拒绝超限响应，支持超时和主动取消', async () => {
    await assert.rejects(req('/large'), /2 MiB/)
    await assert.rejects(req('/gzip-large'), { code: 'ERR_BUFFER_TOO_LARGE' })
    await assert.rejects(req('/timeout', { timeout: 50 }), { name: 'AbortError' })
    const cancel = new AbortController()
    const task = req('/hang', {}, cancel.signal)
    setTimeout(() => cancel.abort(), 50)
    await assert.rejects(task, { name: 'AbortError' })
  })

  await t.test('逐跳检查协议、域名解析结果和 IP 字面量', async () => {
    await assert.rejects(req('/file'), /HTTP/)
    await assert.rejects(req('/private'), /公网/)
    await assert.rejects(req('file:///example'), /HTTP/)
    await assert.rejects(req('http://user:pass@' + base.host + '/echo'), /HTTP/)
    for (const host of [
      '0.0.0.0', '127.1', '2130706433', '0x7f000001', '172.16.0.1', '10.0.0.1',
      '169.254.0.1', '100.86.0.1', '192.168.0.1', '198.18.0.1', '224.0.0.1',
      '[::1]', '[::ffff:127.0.0.1]', '[fe80::1]', '[fc00::1]', '[2001:db8::1]'
    ]) {
      await assert.rejects(req('http://' + host + ':1/echo'), /公网/)
    }
  })
})

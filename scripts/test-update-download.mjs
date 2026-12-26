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

function chunks() {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(content.subarray(0, 4))
      controller.enqueue(content.subarray(4))
      controller.close()
    }
  }))
}

async function setup(t, fetchMock = chunks) {
  t.mock.method(globalThis, 'fetch', fetchMock)
  const dir = await mkdtemp(join(tmpdir(), 'tvbox-update-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const controller = new AbortController()
  const download = (file = asset, progress = () => {}) => downloadUpdate(file, dir, controller.signal, progress)
  return { dir, controller, download }
}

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
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual(await readdir(dir), [])
})

test('第一块写入后取消下载，清理临时文件', async t => {
  const { dir, controller, download } = await setup(t)
  await assert.rejects(download(asset, () => controller.abort()), { name: 'AbortError' })
  assert.deepEqual(await readdir(dir), [])
})

// node scripts/test-store-flush.mjs 只操作内存中的模拟文件。
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import { build } from 'esbuild'

const { outputFiles } = await build({
  stdin: {
    contents: "export * from './store'; export { promises as fs, disk } from 'node:fs'",
    resolveDir: fileURLToPath(new URL('../src/main/services/', import.meta.url))
  },
  platform: 'node', format: 'esm', bundle: true, write: false,
  plugins: [{
    name: 'memory-store',
    setup(ctx) {
      ctx.onResolve({ filter: /^(electron|node:fs)$/ }, () => ({ path: 'mock', namespace: 'test' }))
      ctx.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: `
        export const app = { getPath: () => '/mock' }
        export const disk = new Map()
        export const promises = {
          mkdir: async () => {},
          writeFile: async (path, text) => disk.set(path, text),
          rename: async (tmp, path) => { disk.set(path, disk.get(tmp)); disk.delete(tmp) }
        }
      ` }))
    }
  }]
})
const { writeStore, flushStore, flushForUpdate, storePath, fs, disk } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
)
const saved = name => JSON.parse(disk.get(storePath(name)))

test('更新等待防抖写入和后续修改，同名临时文件不会并发写入', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = Promise.withResolvers()
  const rename = fs.rename
  const write = t.mock.method(fs, 'writeFile')
  t.mock.method(fs, 'rename', async (...args) => { await gate.promise; await rename(...args) })
  writeStore('sites', 0)
  writeStore('sites', 1)
  t.mock.timers.tick(199)
  assert.equal(write.mock.callCount(), 0)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(write.mock.callCount(), 1)
  let done = false
  const updating = flushForUpdate().then(() => { done = true })
  writeStore('sites', 2)
  const other = flushStore('sites')
  writeStore('settings', 3)
  await setImmediate()
  assert.equal(done, false)
  assert.equal(write.mock.callCount(), 1)
  gate.resolve()
  await Promise.all([updating, other])
  assert.equal(saved('sites'), 2)
  assert.equal(saved('settings'), 3)
  assert.equal(disk.size, 2)
})

test('写入失败中止更新，旧文件仍可读，恢复后能重试最新数据', async t => {
  writeStore('history', 1)
  await flushStore()
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error('磁盘已满') })
  t.mock.method(console, 'error', () => {})
  writeStore('history', 2)
  const regular = flushStore('history')
  await assert.rejects(flushForUpdate(), /history\.json.*更新已中止/)
  await regular
  assert.equal(saved('history'), 1)
  rename.mock.restore()
  await flushForUpdate()
  assert.equal(saved('history'), 2)
})

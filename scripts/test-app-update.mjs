// node scripts/test-app-update.mjs，仅模拟 GitHub 元数据，不访问网络或下载文件。
import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/main/services/update.ts', import.meta.url))],
  alias: { '@shared': fileURLToPath(new URL('../src/shared', import.meta.url)) },
  platform: 'node', format: 'esm', bundle: true, write: false,
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(' + JSON.stringify(import.meta.url) + ')' },
  footer: { js: '//# sourceURL=app-update-test.bundle.mjs' }
})
const { checkUpdate } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

const base = 'https://github.com/1714607063/tvbox-desktop/releases'
const digest = 'ab'.repeat(32)
function asset(kind, version = '0.10.0') {
  const name = `TVBox.Desktop-${version}-x64.${kind}`
  return {
    name, size: 1024, state: 'uploaded', digest: 'sha256:' + digest,
    browser_download_url: `${base}/download/v${version}/${name}`
  }
}

function mockLatest(t) {
  const release = { tag_name: 'v0.10.0', draft: false, prerelease: false, assets: [asset('zip')] }
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), 'https://api.github.com/repos/1714607063/tvbox-desktop/releases/latest')
    return Response.json(release)
  })
  return release
}

test('本地版本相同或更高时不提供更新包', async t => {
  const release = mockLatest(t)
  release.tag_name = 'v0.2.0'
  release.assets = [asset('exe', '0.2.0')]
  for (const version of ['0.2.0', '0.2.1']) {
    const info = await checkUpdate(version)
    assert.equal(info.currentVersion, version)
    assert.equal(info.latestVersion, '0.2.0')
    assert.equal(info.available, false)
    assert.deepEqual(info.assets, [])
  }
})

test('按数字比较版本，兼容只发布 ZIP 的正式版', async t => {
  const release = mockLatest(t)
  const info = await checkUpdate('0.9.0')
  assert.equal(info.available, true)
  assert.equal(info.latestVersion, '0.10.0')
  assert.equal(info.releaseUrl, base + '/tag/v0.10.0')
  const zip = release.assets[0]
  assert.deepEqual(info.assets, [{ kind: 'zip', name: zip.name, size: zip.size, url: zip.browser_download_url, sha256: digest }])
  release.assets.push(asset('exe'), asset('exe.blockmap'), asset('exe', '0.9.0'))
  assert.deepEqual((await checkUpdate('0.9.0')).assets.map(a => a.kind).sort(), ['exe', 'zip'])
})

test('没有可信附件时只保留项目发布页', async t => {
  const release = mockLatest(t)
  for (const change of [
    { digest: null }, { digest: 'sha256:bad' }, { state: 'new' }, { size: 0 },
    { browser_download_url: 'https://example.invalid/download' },
    { browser_download_url: asset('zip').browser_download_url.replace('/1714607063/', '/other-owner/') },
    { browser_download_url: asset('zip', '0.9.0').browser_download_url }
  ]) {
    release.assets = [{ ...asset('zip'), ...change }, { ...asset('exe'), name: 'Other.exe' }]
    const info = await checkUpdate('0.9.0')
    assert.equal(info.available, true)
    assert.equal(info.releaseUrl, base + '/tag/v0.10.0')
    assert.deepEqual(info.assets, [])
  }
})

test('拒绝草稿、预发布及不合法的版本标签', async t => {
  const release = mockLatest(t)
  const initial = { ...release }
  for (const patch of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.2' }, { tag_name: 'v1.2.3-beta' }, { tag_name: 'v1.2.3/path' }]) {
    Object.assign(release, initial, patch)
    await assert.rejects(checkUpdate('0.9.0'))
  }
})

test('GitHub 错误不误报为已是最新版', async t => {
  for (const status of [403, 404, 429, 500]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }))
    await assert.rejects(checkUpdate('0.9.0'))
  }
})

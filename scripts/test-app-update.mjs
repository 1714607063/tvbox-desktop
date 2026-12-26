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
function asset(kind, version = '0.10.0', tag = 'v' + version) {
  const name = `TVBox.Desktop-${version}-x64.${kind}`
  return {
    name, size: 1024, state: 'uploaded', digest: 'sha256:' + digest,
    browser_download_url: `${base}/download/${tag}/${name}`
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
  release.name = 'v0.8.0' // 版本标签优先于标题
  const info = await checkUpdate('0.9.0')
  assert.equal(info.available, true)
  assert.equal(info.latestVersion, '0.10.0')
  assert.equal(info.releaseUrl, base + '/tag/v0.10.0')
  const zip = release.assets[0]
  assert.deepEqual(info.assets, [{ kind: 'zip', name: zip.name, size: zip.size, url: zip.browser_download_url, sha256: digest }])
  release.assets.push(asset('exe'), asset('exe.blockmap'), asset('exe', '0.9.0'))
  assert.deepEqual((await checkUpdate('0.9.0')).assets.map(a => a.kind).sort(), ['exe', 'zip'])
})

test('prod 从标题读取版本，发布页和附件仍使用原标签', async t => {
  const release = mockLatest(t)
  release.tag_name = 'prod'
  release.name = 'v0.2.1'
  release.assets = ['exe', 'zip'].map(kind => asset(kind, '0.2.1', 'prod'))
  const same = await checkUpdate('0.2.1')
  assert.equal(same.available, false)
  assert.deepEqual(same.assets, [])

  const info = await checkUpdate('0.2.0')
  assert.equal(info.latestVersion, '0.2.1')
  assert.equal(info.available, true)
  assert.equal(info.releaseUrl, base + '/tag/prod')
  assert.deepEqual(info.assets.map(a => a.url).sort(), release.assets.map(a => a.browser_download_url).sort())

  release.assets = [asset('exe', '0.2.1')]
  assert.deepEqual((await checkUpdate('0.2.0')).assets, [])
})

test('合法标题不能绕过标签校验，prod 只接受正式版标题', async t => {
  const release = mockLatest(t)
  const initial = { ...release, tag_name: 'prod', name: 'v0.2.1' }
  for (const patch of [
    { name: 'v0.2' }, { name: 'v0.2.1-beta' }, { prerelease: true },
    { tag_name: 'v0.2.1-beta' }, { tag_name: 'v0.2.1/path' }
  ]) {
    Object.assign(release, initial, patch)
    await assert.rejects(checkUpdate('0.2.0'))
  }
})

test('prod 标题已更新时单独提供可校验的同版 EXE，新版附件上传后切回正常更新', async t => {
  const release = mockLatest(t)
  release.tag_name = 'prod'
  release.name = 'v0.2.2'
  release.assets = ['exe', 'zip'].map(kind => asset(kind, '0.2.1', 'prod'))
  const pending = await checkUpdate('0.2.1')
  assert.equal(pending.available, true)
  assert.equal(pending.packageVersion, '0.2.1')
  assert.deepEqual(pending.assets, [])
  assert.equal(pending.fallbackInstaller.kind, 'exe')
  assert.equal(pending.fallbackInstaller.url, release.assets[0].browser_download_url)
  assert.equal(pending.fallbackInstaller.sha256, digest)
  const setup = asset('exe', '0.2.2', 'prod')
  setup.name = setup.name.replace('TVBox.Desktop', 'TVBox-Desktop')
  setup.browser_download_url = base + '/download/prod/' + setup.name
  release.assets.push(setup)
  const ready = await checkUpdate('0.2.1')
  assert.equal(ready.packageVersion, undefined)
  assert.equal(ready.fallbackInstaller, undefined)
  assert.deepEqual(ready.assets.map(a => a.name), [setup.name])
})

test('忽略低于本机版本、未校验、指向外站或只有 ZIP 的备用包', async t => {
  const release = mockLatest(t)
  release.tag_name = 'prod'
  release.name = 'v0.2.2'
  const exe = asset('exe', '0.2.1', 'prod')
  for (const file of [
    asset('exe', '0.2.0', 'prod'), asset('zip', '0.2.1', 'prod'),
    { ...exe, digest: null }, { ...exe, browser_download_url: 'https://example.invalid/file.exe' }
  ]) {
    release.assets = [file]
    assert.equal((await checkUpdate('0.2.1')).fallbackInstaller, undefined)
  }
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

test('只读取已验证附件的正整数编号，下载地址仍由项目仓库决定', async t => {
  const release = mockLatest(t)
  const file = release.assets[0]
  file.id = 123456
  file.url = 'https://example.invalid/other'
  const update = await checkUpdate('0.9.0')
  assert.equal(update.assets[0].id, 123456)
  assert.equal(update.assets[0].url, file.browser_download_url)
  file.id = '../other'
  assert.equal((await checkUpdate('0.9.0')).assets[0].id, undefined)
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

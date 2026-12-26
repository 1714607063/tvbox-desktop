// node scripts/test-update-installer.mjs。只操作临时文件，安装包和应用启动均使用替身。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const dir = fileURLToPath(new URL('../src/main/services/', import.meta.url))
const script = await readFile(join(dir, 'applyUpdate.ps1'), 'utf8')
const { outputFiles } = await build({
  entryPoints: [join(dir, 'updateInstaller.ts')], platform: 'node', format: 'esm', bundle: true,
  write: false, loader: { '.ps1': 'text' }, define: { 'process.platform': '"win32"', 'process.arch': '"x64"' }
})
const { planInstall, prepareInstall } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const windows = process.platform === 'win32'
const exeName = 'TVBox Desktop.exe'

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'TVBox 更新测试 & '))
  t.after(() => rm(temp, { recursive: true, force: true, maxRetries: 4 }))
  const root = join(temp, '程序')
  await mkdir(join(root, 'data'), { recursive: true })
  await writeFile(join(root, 'data', 'settings.json'), 'my settings')
  const exe = join(root, exeName)
  await writeFile(exe, 'old')
  const file = join(temp, 'dummy.exe')
  await writeFile(file, 'not an executable')
  return { temp, root, exe, file }
}

test('源码、免安装版与安装版更新都只选 EXE，只有已安装的程序可以原地更新', async t => {
  const { root, exe } = await fixture(t)
  const installer = { kind: 'exe' }
  const zip = { kind: 'zip' }
  const info = { available: true, latestVersion: '1.0.0', assets: [zip, installer] }
  for (const packaged of [false, true]) {
    const plan = planInstall(info, packaged, exe)
    assert.equal(plan.mode, 'setup')
    assert.equal(plan.asset, installer)
    assert.equal(planInstall({ ...info, assets: [zip] }, packaged, exe), undefined)
  }
  const fallback = planInstall({ ...info, assets: [], packageVersion: '0.2.1', fallbackInstaller: installer }, false, exe)
  assert.equal(fallback.mode, 'setup')
  assert.equal(fallback.asset, installer)
  assert.equal(fallback.version, '0.2.1')
  await writeFile(join(root, 'Uninstall TVBox Desktop.exe'), '')
  assert.equal(planInstall(info, true, exe).mode, 'nsis')
  assert.equal(planInstall(info, true, exe).asset, installer)
  assert.equal(planInstall({ ...info, assets: [zip] }, true, exe), undefined)
  assert.equal(planInstall({ ...info, assets: [installer] }, false, exe).mode, 'setup')
  assert.equal(planInstall({ ...info, assets: [] }, true, exe), undefined)
  assert.equal(planInstall({ ...info, available: false }, true, exe), undefined)
})

test('准备进程拒绝将 ZIP 当作安装程序运行', { skip: !windows }, async t => {
  const { root, temp } = await fixture(t)
  const zip = join(temp, 'package.zip')
  await writeFile(zip, 'zip')
  const sha256 = createHash('sha256').update('zip').digest('hex')
  const plan = { directory: root, version: '1.0.0', mode: 'setup', asset: { sha256 } }
  await assert.rejects(prepareInstall(plan, zip, new AbortController().signal, async () => assert.fail()), /仅支持 EXE/)
})

test('文件扩展名和摘要正确但缺少 TVBox 产品和版本信息时拒绝运行', { skip: !windows }, async t => {
  const { root, file } = await fixture(t)
  const sha256 = createHash('sha256').update(await readFile(file)).digest('hex')
  const plan = { directory: root, version: '1.0.0', mode: 'setup', asset: { sha256 } }
  await assert.rejects(prepareInstall(plan, file, new AbortController().signal, async () => assert.fail()), /程序版本与发布版本不符/)
})

test('真实准备进程在包被改动时拒绝安装，主进程不会收到就绪信号', { skip: !windows }, async t => {
  const { root, file } = await fixture(t)
  const plan = { directory: root, version: '1.0.0', mode: 'setup', asset: { sha256: '0'.repeat(64) } }
  let flushed = false
  await assert.rejects(prepareInstall(plan, file, new AbortController().signal, async () => { flushed = true }), /校验失败/)
  assert.equal(flushed, false)
})

test('Windows 进程在保存完成、父进程退出之后才接手', { skip: !windows }, async t => {
  const { temp, root, file } = await fixture(t)
  const sha256 = createHash('sha256').update(await readFile(file)).digest('hex')
  const plan = { directory: root, version: '1.0.0', mode: 'setup', asset: { sha256 } }
  // 只用空壳文件和写标记的替身，真实运行进程交接及等待父进程退出流程。
  const ps = script
    .replace('Assert-TVBoxVersion $package', '# 非可执行测试文件')
    .replace('Start-Process -FilePath $package }', '[IO.File]::AppendAllText($package, " launched") }')
    .replace('Add-Type -AssemblyName System.Windows.Forms', '[IO.File]::AppendAllText($package, $_.Exception.Message)')
    .replace('[void][Windows.Forms.MessageBox]::Show($message, \'TVBox Desktop\')', 'throw $message')
  assert(ps.includes('AppendAllText') && !ps.includes('Start-Process -FilePath $package }'))
  const childFile = join(temp, 'fixture.cjs')
  await build({
    stdin: { resolveDir: dir, contents: [
      "import { prepareInstall } from './updateInstaller'",
      "import { appendFile } from 'node:fs/promises'",
      'prepareInstall(' + JSON.stringify(plan) + ',' + JSON.stringify(file) + ',new AbortController().signal,',
      '  () => appendFile(' + JSON.stringify(file) + ', " saved")).then(() => console.log("handoff"))'
    ].join('\n') },
    plugins: [{ name: 'test-install', setup(ctx) {
      ctx.onLoad({ filter: /\.ps1$/ }, () => ({ contents: ps, loader: 'text' }))
    } }],
    platform: 'node', bundle: true, format: 'cjs', outfile: childFile
  })
  const child = spawnSync(process.execPath, [childFile], { windowsHide: true, encoding: 'utf8', timeout: 12000 })
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stdout, /handoff/)
  for (let retry = 0; retry < 40; retry++) {
    if ((await readFile(file, 'utf8')).endsWith('launched')) break
    await delay(100)
  }
  assert.equal(await readFile(file, 'utf8'), 'not an executable saved launched')
})

for (const fail of [false, true]) {
  test(fail ? 'EXE 安装失败后恢复原数据' : 'EXE 安装成功后保留数据并启动新版', { skip: !windows }, async t => {
    const { root, exe, temp, file } = await fixture(t)
    const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const source = script.replaceAll('Start-Process ', 'Invoke-TestLaunch ')
      .replace('Assert-TVBoxVersion $exe', 'Assert-TestVersion $exe')
      .split(/\r?\ntry \{\r?\n  \$parent =/)[0]
    assert(!source.includes('$parent.WaitForExit') && !source.includes('Start-Process'))
    const mock = [
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
      '$work = Join-Path $env:TEST_TEMP work',
      '[void][IO.Directory]::CreateDirectory($work)',
      'function Assert-TestVersion($path) { if ([IO.File]::ReadAllText($path) -ne "new") { throw "no new exe" } }',
      'function Invoke-TestLaunch($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru, [switch]$Wait) {',
      '  if ($FilePath -eq $package) {',
      '    if (Test-Path -LiteralPath (Join-Path $root "data")) { throw "unprotected data" }',
      '    if ($env:TEST_FAIL -eq "yes") { return @{ExitCode=9} }',
      '    [IO.File]::WriteAllText($exe, "new")',
      '    return @{ExitCode=0}',
      '  }',
      '  Assert-TestVersion $exe',
      '  Write-Output "STARTED"',
      '}',
      'try { Install-TVBoxNsis }',
      'catch { Write-Output ("FAILED " + $_.Exception.Message) }'
    ].join('\n')
    const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', source + '\n' + mock], {
      windowsHide: true, encoding: 'utf8', timeout: 20000,
      env: { ...process.env, PSModulePath: join(dirname(shell), 'Modules'),
        TVBOX_ROOT: root, TVBOX_MODE: 'nsis', TVBOX_PACKAGE: file, TEST_TEMP: temp, TEST_FAIL: fail ? 'yes' : 'no' }
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, fail ? /FAILED 安装程序退出码 9/ : /STARTED/)
    assert.equal(await readFile(exe, 'utf8'), fail ? 'old' : 'new')
    assert.equal(await readFile(join(root, 'data', 'settings.json'), 'utf8'), 'my settings')
  })
}

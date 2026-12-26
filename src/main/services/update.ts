import { createHash } from 'node:crypto'
import { mkdtemp, open, rename, rmdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { RELEASE_REPO, RELEASES_URL, type UpdateAsset, type UpdateInfo } from '@shared/update'
import { request } from './http'

const USER_AGENT = 'TVBox-Desktop-Updater'
const LATEST = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`

function versionParts(version: string): number[] {
  if (!/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version)) {
    throw new Error('版本号格式无效')
  }
  return version.split('.').map(Number)
}

function isNewer(latest: string, current: string): boolean {
  const remote = versionParts(latest)
  const local = versionParts(current.split(/[-+]/, 1)[0])
  for (let i = 0; i < 3; i++) {
    if (remote[i] !== local[i]) return remote[i] > local[i]
  }
  return current.split('+', 1)[0].includes('-')
}

// 只接受该仓库本次发布的 Windows x64 包，不从发布说明或渲染进程读取下载地址。
function releaseAssets(raw: unknown, tag: string, version: string): UpdateAsset[] {
  const assets: UpdateAsset[] = []
  if (!Array.isArray(raw)) return assets
  for (const kind of ['exe', 'zip'] as const) {
    const name = `TVBox.Desktop-${version}-x64.${kind}`
    const file = raw.find((a) => a?.name === name || a?.name === name.replace('TVBox.Desktop', 'TVBox Desktop'))
    if (file?.state !== 'uploaded' || !Number.isSafeInteger(file.size) || file.size <= 0) continue
    const url = `${RELEASES_URL}/download/${tag}/${encodeURIComponent(file.name)}`
    const digest = /^sha256:([a-f0-9]{64})$/i.exec(file.digest)
    if (!digest || file.browser_download_url !== url) continue
    assets.push({ kind, name: file.name, size: file.size, url, sha256: digest[1].toLowerCase() })
  }
  return assets
}

export async function checkUpdate(currentVersion: string): Promise<UpdateInfo> {
  const res = await request(LATEST, {
    header: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' },
    timeout: 15, maxBytes: 2 * 1024 * 1024, allowHttpError: true, redirect: 'error'
  })
  if (res.status === 403 || res.status === 429) throw new Error('GitHub 请求受限，请稍后重试')
  if (res.status === 404) throw new Error('未找到公开发行版')
  if (!res.ok) throw new Error(`检查更新失败（HTTP ${res.status}）`)
  const release = JSON.parse(res.buffer.toString('utf8'))
  const tag = release?.tag_name
  if (typeof tag !== 'string' || release.draft || release.prerelease) throw new Error('未找到有效的正式版')
  const latestVersion = tag.replace(/^v/i, '')
  const available = isNewer(latestVersion, currentVersion)
  return {
    currentVersion, latestVersion, available,
    releaseUrl: `${RELEASES_URL}/tag/${tag}`,
    assets: available ? releaseAssets(release.assets, tag, latestVersion) : []
  }
}

/** GitHub 会把发布附件重定向到带临时凭据的下载地址。 */
async function fetchAsset(url: string, signal: AbortSignal): Promise<Response> {
  const allowed = ['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com']
  for (let i = 0; i < 5; i++) {
    const target = new URL(url)
    if (target.protocol !== 'https:' || !allowed.includes(target.host) || target.username || target.password) {
      throw new Error('下载地址不属于项目发布站点')
    }
    const res = await fetch(target, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal })
    if (res.ok) return res
    await res.body?.cancel()
    const location = res.headers.get('location')
    if (!location || ![301, 302, 303, 307, 308].includes(res.status)) throw new Error(`下载失败（HTTP ${res.status}）`)
    url = new URL(location, target).href
  }
  throw new Error('下载重定向次数过多')
}

/** 写入独立下载目录，长度和 SHA-256 均匹配后才使用正式文件名。 */
export async function downloadUpdate(
  asset: UpdateAsset, downloads: string, signal: AbortSignal, onProgress: (percent: number) => void
): Promise<string> {
  const dir = await mkdtemp(join(downloads, 'TVBox-'))
  const partial = join(dir, 'download.part')
  const file = join(dir, asset.name)
  const idle = new AbortController()
  const timer = setTimeout(() => idle.abort(), 45_000)
  const combined = AbortSignal.any([signal, idle.signal])
  try {
    const response = await fetchAsset(asset.url, combined)
    if (!response.body) throw new Error('下载内容为空')
    const hash = createHash('sha256')
    let size = 0
    let percent = 0
    const output = await open(partial, 'wx')
    try {
      for await (const chunk of response.body) {
        timer.refresh()
        combined.throwIfAborted()
        size += chunk.byteLength
        if (size > asset.size) throw new Error('安装包大小异常')
        hash.update(chunk)
        await output.writeFile(chunk)
        const next = Math.min(99, Math.floor(100 * size / asset.size))
        if (next > percent) {
          percent = next
          onProgress(percent)
        }
      }
    } finally {
      await output.close()
    }
    combined.throwIfAborted()
    if (size !== asset.size || hash.digest('hex') !== asset.sha256) throw new Error('更新包校验失败，请重新下载')
    await rename(partial, file)
    return file
  } catch (err) {
    await unlink(partial).catch(() => {})
    await rmdir(dir).catch(() => {})
    if (idle.signal.aborted) throw new Error('下载超时，请重试')
    throw err
  } finally {
    clearTimeout(timer)
    idle.abort()
  }
}

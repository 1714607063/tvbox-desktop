import { RELEASE_REPO, RELEASES_URL, type UpdateAsset, type UpdateInfo } from '@shared/update'
import { request } from './http'
export { downloadUpdate } from './updateDownload'

const USER_AGENT = 'TVBox-Desktop-Updater'
const LATEST = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`

function versionParts(value: unknown, field: string): number[] {
  const version = typeof value === 'string' ? value.replace(/^v/i, '') : ''
  if (!/^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/.test(version)) {
    throw new Error(`${field}格式无效，请使用 v1.2.3 这样的版本号`)
  }
  return version.split('.').map(Number)
}

function isNewer(remote: number[], current: string): boolean {
  const local = versionParts(current.split(/[-+]/, 1)[0], '本地版本号')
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
    const names = [name, name.replace('TVBox.Desktop', 'TVBox Desktop'), name.replace('TVBox.Desktop', 'TVBox-Desktop')]
    const file = raw.find((a) => names.includes(a?.name))
    if (file?.state !== 'uploaded' || !Number.isSafeInteger(file.size) || file.size <= 0) continue
    const url = `${RELEASES_URL}/download/${tag}/${encodeURIComponent(file.name)}`
    const digest = /^sha256:([a-f0-9]{64})$/i.exec(file.digest)
    if (!digest || file.browser_download_url !== url) continue
    assets.push({
      kind, name: file.name, size: file.size, url, sha256: digest[1].toLowerCase(),
      ...(Number.isSafeInteger(file.id) && file.id > 0 ? { id: file.id } : {})
    })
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
  // 固定标签 prod 的版本号写在发行版标题中，发布页和附件链接仍使用原始标签。
  const remote = tag.toLowerCase() === 'prod'
    ? versionParts(typeof release.name === 'string' ? release.name.trim() : '', 'prod 发行版标题')
    : versionParts(tag, 'GitHub 发行版标签')
  const latestVersion = remote.join('.')
  const available = isNewer(remote, currentVersion)
  const assets = available ? releaseAssets(release.assets, tag, latestVersion) : []
  const versions = available && !assets.length && Array.isArray(release.assets)
    ? release.assets.map((file: { name?: string }) =>
        /^TVBox[. -]Desktop-((?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2})-x64\.(?:exe|zip)$/.exec(file?.name ?? '')?.[1]
      ).filter(Boolean) : []
  const packageVersion: string | undefined = versions.length && new Set(versions).size === 1 && versions[0] !== latestVersion
    ? versions[0] : undefined
  // prod 的标题和附件可能分开上传。允许用户运行同版安装包，避免把旧版当作新版自动升级。
  const fallbackInstaller = packageVersion && tag.toLowerCase() === 'prod' &&
    isNewer(remote, packageVersion) && !isNewer(versionParts(currentVersion.split(/[-+]/, 1)[0], '本地版本号'), packageVersion)
    ? releaseAssets(release.assets, tag, packageVersion).find(a => a.kind === 'exe') : undefined
  return {
    currentVersion, latestVersion, available,
    releaseUrl: `${RELEASES_URL}/tag/${tag}`,
    assets,
    ...(packageVersion ? { packageVersion } : {}),
    ...(fallbackInstaller ? { fallbackInstaller } : {})
  }
}

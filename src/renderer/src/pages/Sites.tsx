import { useMemo, useState } from 'react'
import type { Site, SiteSortMode, SiteType, TestResult } from '@shared/types'
import { SITE_TYPE_LABEL, SITE_TYPE_TAG } from '@shared/siteLabels'
import { speedRank } from '../../../shared/siteSpeed'
import { Switch } from '@/components/Switch'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'

const TYPE_ORDER: SiteType[] = [3, 4, 5, 6, 7, 8, 1, 0, 2]

function SiteHealth({ site, result }: { site: Site; result?: TestResult }): JSX.Element {
  const last = result ? (result.ok ? result.ms : -1) : site.health
  if (last === undefined) return <span className="health">未测试</span>
  const stats = result?.testStats ?? site.testStats
  const avg = stats?.averageMs ?? (last >= 0 ? last : undefined)
  const recent = result?.inconclusive ? '本次未判定' : last >= 0 ? `最近 ${last}ms` : '最近失败'
  const average = avg === undefined ? '平均 —' : `平均 ${Math.round(avg * 10) / 10}ms`
  const message = result?.message ?? ''
  const counts = stats ? `共测试 ${stats.attempts} 次，平均耗时仅统计成功的 ${stats.successes} 次` : ''
  return (
    <span className="health" title={[counts, message].filter(Boolean).join('\n')}>
      {!result?.inconclusive && <span className={`dot ${last >= 0 ? 'ok' : 'bad'}`} />}
      {recent} · {average}
      {message && <span className="truncate">· {message}</span>}
    </span>
  )
}

export function Sites(): JSX.Element {
  const sites = useApp((s) => s.sites)
  const setSiteEnabled = useApp((s) => s.setSiteEnabled)
  const setSitesEnabled = useApp((s) => s.setSitesEnabled)
  const refreshSites = useApp((s) => s.refreshSites)
  const refreshAll = useApp((s) => s.refreshAll)
  const sources = useApp((s) => s.sources)
  const siteSort = useApp((s) => s.settings?.siteSort ?? 'speed')
  const autoDisable = useApp((s) => s.settings?.autoDisableSites ?? true)
  const updateSettings = useApp((s) => s.updateSettings)
  const testing = useApp((s) => s.siteTesting)
  const health = useApp((s) => s.siteTestResults)
  const testSites = useApp((s) => s.testSites)
  const [binding, setBinding] = useState<{ key: string; url: string } | null>(null)
  const notify = useApp((s) => s.notify)

  const [kw, setKw] = useState('')
  const [typeFilter, setTypeFilter] = useState<'all' | SiteType>('all')
  const [sourceFilter, setSourceFilter] = useState<string>('all')
  const [onlyEnabled, setOnlyEnabled] = useState(false)

  const sourceNames = useMemo(
    () => Array.from(new Set(sites.map((s) => s.sourceName))).sort(),
    [sites]
  )

  const typeCounts = useMemo(() => {
    const map = new Map<SiteType, number>()
    for (const s of sites) map.set(s.type, (map.get(s.type) ?? 0) + 1)
    return map
  }, [sites])

  const testResultsForFilter = kw.trim() ? health : undefined
  const matched = useMemo(() => {
    const k = kw.trim().toLowerCase()
    const list = sites.filter((s) => {
      if (typeFilter !== 'all' && s.type !== typeFilter) return false
      if (sourceFilter !== 'all' && s.sourceName !== sourceFilter) return false
      if (!k) return true
      return (
        s.name.toLowerCase().includes(k) ||
        s.key.toLowerCase().includes(k) ||
        s.api.toLowerCase().includes(k) ||
        s.displayUrl?.toLowerCase().includes(k) ||
        testResultsForFilter?.get(s.key)?.displayUrl?.toLowerCase().includes(k)
      )
    })
    if (siteSort !== 'default') list.sort((a, b) => speedRank(a, siteSort) - speedRank(b, siteSort))
    return list
  }, [sites, kw, typeFilter, sourceFilter, siteSort, testResultsForFilter])

  async function linkT4(site: Site, value: string): Promise<void> {
    const source = sources.find((s) => s.id === site.sourceId)
    if (!source) return
    const t4Endpoints = { ...source.t4Endpoints, [site.key]: value.trim() }
    if (!value.trim()) delete t4Endpoints[site.key]
    try {
      await window.api.sources.update(source.id, { t4Endpoints })
      setBinding(null)
      await refreshAll()
      notify(value.trim() ? '已关联 T4 接口，可点击测试检查连接' : '已恢复原站点配置', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }

  const enabled = matched.filter((s) => s.enabled)
  const filtered = onlyEnabled ? enabled : matched
  const targets = enabled.filter((s) => !s.unsupported)
  const enableAll = matched.length > 0 && enabled.length === 0
  const bulkSites = enableAll ? matched.filter((s) => !s.unsupported) : enabled

  if (!sites.length) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">影视源</div>
            <div className="page-sub">配置源中解析出的全部站点</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="layers" size={26} />}
          title="还没有任何影视源"
          desc="影视源来自你添加的 JSON 配置。到「设置」里添加一个订阅地址或本地配置文件，这里就会列出全部站点。"
        />
      </div>
    )
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">影视源</div>
          <div className="page-sub">
            共 {sites.length} 个站点 · 已启用且兼容 {sites.filter((s) => s.enabled && !s.unsupported).length} 个 ·
            当前列表 {filtered.length} 个
          </div>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-sm" disabled={!!testing} onClick={() => void refreshSites()}>
            <Icon name="refresh" size={14} /> 刷新列表
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!!testing || !targets.length}
            title="测试当前列表中已启用且兼容的站点"
            onClick={() => void testSites(targets)}
          >
            {testing ? (
              <><span className="spin" /> 测试中 {testing.total - testing.pending.size}/{testing.total}</>
            ) : (
              <><Icon name="check" size={14} /> 测试当前列表</>
            )}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void setSitesEnabled(bulkSites.map((s) => s.key), enableAll)}
            disabled={!!testing || !bulkSites.length}
          >
            {enableAll ? '全部启用' : '全部禁用'}
          </button>
        </div>
      </div>

      <div className="filter-bar">
        <div className="search-box" style={{ width: 260 }}>
          <span className="search-icon">
            <Icon name="search" size={15} />
          </span>
          <input value={kw} placeholder="搜索站点名称 / key / 接口" onChange={(e) => setKw(e.target.value)} />
        </div>

        <div className="chips">
          <button
            type="button"
            className={`chip${typeFilter === 'all' ? ' active' : ''}`}
            onClick={() => setTypeFilter('all')}
          >
            全部类型 <span className="chip-count">{sites.length}</span>
          </button>
          {TYPE_ORDER.filter((t) => typeCounts.has(t)).map((t) => (
            <button
              key={t}
              type="button"
              className={`chip${typeFilter === t ? ' active' : ''}`}
              onClick={() => setTypeFilter(t)}
            >
              {SITE_TYPE_LABEL[t]} <span className="chip-count">{typeCounts.get(t)}</span>
            </button>
          ))}
        </div>

        <div className="grow" />

        {sourceNames.length > 1 ? (
          <select
            className="input"
            style={{ width: 170 }}
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
          >
            <option value="all">全部配置源</option>
            {sourceNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        ) : null}

        <div className="chips">
          <label className={`chip site-sort${siteSort !== 'default' ? ' active' : ''}`}>
            <Icon name="clock" size={13} />
            <select
              aria-label="影视源排序方式"
              value={siteSort}
              onChange={(e) => void updateSettings({ siteSort: e.target.value as SiteSortMode })}
            >
              <option value="speed">按速度排序</option>
              <option value="average">按平均速度排序</option>
              <option value="default">原始顺序</option>
            </select>
          </label>
          <button
            type="button"
            className={`chip${autoDisable ? ' active' : ''}`}
            aria-pressed={autoDisable}
            disabled={!!testing}
            title="单独或批量测试后，自动停用本次测试失败的站点，可手动重新启用"
            onClick={() => void updateSettings({ autoDisableSites: !autoDisable })}
          >
            {autoDisable ? <Icon name="check" size={13} /> : null} 自动关闭不可用源
          </button>
          <button
            type="button"
            className={`chip${onlyEnabled ? ' active' : ''}`}
            onClick={() => setOnlyEnabled((v) => !v)}
          >
            只看已启用
          </button>
        </div>
      </div>

      <div className="panel">
        <div className="list">
          {filtered.map((site) => {
            if (binding?.key === site.key) return (
              <form key={site.key} className="list-row" onSubmit={(event) => {
                event.preventDefault()
                if (binding.url.trim()) void linkT4(site, binding.url)
              }}>
                <div className="field grow">
                  <label htmlFor="t4-address">为「{site.name}」关联已有的 T4 服务</label>
                  <input id="t4-address" className="input" type="url" required value={binding.url}
                    placeholder="https://example.org/t4?site=demo" autoFocus
                    onChange={(e) => setBinding({ key: site.key, url: e.target.value })} />
                  <div className="field-hint">请填写能独立提供本站内容的完整接口地址。插件文件和参数不会上传。</div>
                </div>
                <button type="submit" className="btn btn-sm btn-primary">保存</button>
                {site.linkedT4 ? <button type="button" className="btn btn-sm" onClick={() => void linkT4(site, '')}>解除关联</button> : null}
                <button type="button" className="btn btn-sm" onClick={() => setBinding(null)}>取消</button>
              </form>
            )
            const result = health.get(site.key)
            const address = site.protocol === 'xbpq'
              ? result?.displayUrl || site.displayUrl || '未找到站点地址'
              : site.api || '未配置接口'
            return (
              <div className="list-row" key={site.key}>
                <Switch
                  checked={site.enabled}
                  disabled={!!testing || Boolean(site.unsupported)}
                  onChange={(v) => void setSiteEnabled(site.key, v)}
                  title={site.unsupported ?? '启用 / 停用该站点'}
                />

                <div className="list-row-main">
                  <div className="list-row-title site-name">
                    <span className="truncate">{site.name}</span>
                    <span className={`tag ${SITE_TYPE_TAG[site.type]}`}>{SITE_TYPE_LABEL[site.type]}</span>
                    {site.searchable ? <span className="tag tag-outline">可搜索</span> : null}
                    {!site.searchable && !site.unsupported ? (
                      <span className="tag tag-outline">仅浏览</span>
                    ) : null}
                  </div>
                  <div className="list-row-sub">
                    <span className="site-key">{site.key}</span>
                    <span style={{ margin: '0 8px' }}>·</span>
                    {site.unsupported ? (
                      <span style={{ color: 'var(--warn)' }}>{site.unsupported}</span>
                    ) : (
                      <span className="mono" title={site.protocol === 'xbpq' ? address : undefined}>{address}</span>
                    )}
                  </div>
                </div>

                <SiteHealth site={site} result={result} />

                <div className="list-row-actions">
                  {site.protocol === 'spider' || site.linkedT4 ? (
                    <button type="button" className="btn btn-sm"
                      onClick={() => setBinding({ key: site.key, url: site.linkedT4 ? site.api : '' })}>
                      {site.linkedT4 ? '管理 T4' : '关联 T4'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={!!testing || Boolean(site.unsupported)}
                    onClick={() => void testSites([site])}
                  >
                    {testing?.pending.has(site.key) ? <span className="spin" /> : null} 测试
                  </button>
                </div>
              </div>
            )
          })}

          {!filtered.length ? (
            <EmptyState icon={<Icon name="search" size={26} />} title="没有匹配的站点" desc="换个关键词或清空筛选条件试试。" />
          ) : null}
        </div>
      </div>
    </div>
  )
}

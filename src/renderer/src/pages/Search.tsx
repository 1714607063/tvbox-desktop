import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { PullToRefresh } from '@/components/PullToRefresh'
import { VodCard } from '@/components/VodCard'
import { Icon } from '@/components/icons'
import { mergeResults, useApp } from '@/store/useApp'
import type { CategoryBucket } from '@shared/types'

export function Search(): JSX.Element {
  const [params, setParams] = useSearchParams()
  const { key: locationKey } = useLocation()
  const sites = useApp((s) => s.sites)
  const search = useApp((s) => s.search)
  const runSearch = useApp((s) => s.runSearch)
  const clearSearch = useApp((s) => s.clearSearch)
  const categories = useApp((s) => s.categories)
  const categoriesLoading = useApp((s) => s.categoriesLoading)
  const loadCategories = useApp((s) => s.loadCategories)
  const browse = useApp((s) => s.browse)
  const browseCategory = useApp((s) => s.browseCategory)
  const browseMore = useApp((s) => s.browseMore)
  const clearBrowse = useApp((s) => s.clearBrowse)
  const filterCommentary = useApp((s) => s.settings?.filterCommentary ?? true)
  const updateSettings = useApp((s) => s.updateSettings)

  const wdParam = params.get('wd') ?? ''
  const [siteFilter, setSiteFilter] = useState<string | null>(null)
  /** 每次导航只搜索一次，同时允许从历史记录再次提交当前关键词。 */
  const lastRun = useRef('')

  const usable = useMemo(
    () => sites.filter((s) => s.enabled && s.searchable && !s.unsupported),
    [sites]
  )

  // 顶部搜索框进来时自动开搜；没有关键词时进分类目录
  useEffect(() => {
    if (!wdParam || !usable.length) return
    if (lastRun.current === locationKey) return
    lastRun.current = locationKey
    setSiteFilter(null)
    void runSearch(wdParam)
  }, [wdParam, locationKey, usable.length, runSearch])

  // 进入分类页或切换源时读取目录，缓存由主进程管理。空目录返回后不循环重试。
  useEffect(() => {
    if (!wdParam) void loadCategories()
  }, [wdParam, sites, loadCategories])

  // 等目录分批返回完毕再按最终顺序选第一项，保留手动选择和主动清空的结果。
  const clearedBrowse = useRef<typeof browse | null>(null)
  useEffect(() => {
    if (wdParam || !usable.length || categoriesLoading || !categories.length) return
    const current = useApp.getState()
    if (current.categoriesLoading || current.browse.bucket || current.browse === clearedBrowse.current) return
    void browseCategory(categories[0].name)
  }, [wdParam, usable.length, categories, categoriesLoading, browseCategory])

  // 从「搜索结果」切回「分类目录」时把上一次的搜索结果收掉
  const hadWd = useRef('')
  useEffect(() => {
    const previous = hadWd.current
    hadWd.current = wdParam
    if (wdParam || !previous) return
    lastRun.current = ''
    clearSearch()
    setSiteFilter(null)
  }, [wdParam, clearSearch])

  const isBrowsing = !wdParam
  const source = isBrowsing ? browse.results : search.results

  const previousOrder = isBrowsing ? browse.previousOrder : undefined

  const { merged, hidden } = useMemo(
    () =>
      mergeResults(source, {
        keyword: isBrowsing ? '' : search.wd,
        filterCommentary,
        previousOrder
      }),
    [source, isBrowsing, search.wd, filterCommentary, previousOrder]
  )

  const visible = siteFilter ? merged.filter((v) => v.allSiteKeys.includes(siteFilter)) : merged

  const okSites = source.filter((r) => r.ok)
  const failedSites = source.filter((r) => !r.ok)
  const hitCount = okSites.reduce((sum, r) => sum + r.list.length, 0)

  function clearResults(): void {
    lastRun.current = ''
    clearSearch()
    clearBrowse()
    clearedBrowse.current = useApp.getState().browse
    setParams({}, { replace: true })
  }

  const busy = isBrowsing ? browse.running : search.running
  const progressTotal = search.total || usable.length

  // 每次切换标签或追加一页后重新判断是否接近底部，避免沿用上一标签的滚动状态。
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const sentinelVisible = isBrowsing && Boolean(browse.bucket) && !browse.running

  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !sentinelVisible || browse.loadingMore || browse.error || browse.page >= browse.pageCount) return
    const io = new IntersectionObserver(
      (entries) => {
        if (useApp.getState().browse === browse && entries.some((e) => e.isIntersecting)) {
          void browseMore(merged)
        }
      },
      { rootMargin: '500px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [sentinelVisible, browse, browseMore, merged])

  const cards = usable.length && (busy || source.length) ? (
    visible.length ? (
      <div className="poster-grid">
        {visible.map((vod) => (
          <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} />
        ))}
      </div>
    ) : (
      <EmptyState
        title={busy ? '正在加载…' : '这里还没有内容'}
        desc={
          busy
            ? '还有站点在返回数据，结果会陆续出现。'
            : isBrowsing
              ? '换个分类试试，或者到「影视源」页测试站点是否可用。'
              : '换个关键词试试，或者检查站点是否可用。'
        }
      />
    )
  ) : null
  const refresh = (): void => void browseCategory(browse.bucket, browse.sub, true)

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">{isBrowsing ? '分类浏览' : '聚合搜索'}</div>
          <div className="page-sub">
            {isBrowsing ? <BrowseSub /> : (
              `「${search.wd}」· ${okSites.length}/${progressTotal} 个站点有响应 · 命中 ${hitCount} 条 · 合并后 ${merged.length} 部${
                hidden ? ` · 已挡掉 ${hidden} 条解说` : ''
              }`
            )}
          </div>
        </div>
        <div className="page-actions">
          {search.running ? (
            <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
              <span className="spin" />
              正在搜索 {search.done}/{progressTotal}
            </span>
          ) : null}
          {!isBrowsing || browse.bucket ? (
            <button type="button" className="btn btn-sm" onClick={clearResults}>
              清空结果
            </button>
          ) : null}
          <button
            type="button"
            className={`chip ${filterCommentary ? 'active' : ''}`}
            title="隐藏「XX解说 / 一口气看完」这类和正片同名的二创短片"
            onClick={() => void updateSettings({ filterCommentary: !filterCommentary })}
          >
            <Icon name="filter" size={13} /> 过滤解说
            {hidden ? <span className="chip-count">{hidden}</span> : null}
          </button>
        </div>
      </div>

      {!usable.length ? (
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="没有可用的影视源"
          desc="请到「影视源」页启用支持搜索的站点。JS 站点可在设置中按订阅开启。"
          actions={
            <Link className="btn btn-primary" to="/sites">
              前往影视源
            </Link>
          }
        />
      ) : null}

      {usable.length && isBrowsing ? (
        <CategoryBar
          categories={categories}
          loading={categoriesLoading}
          active={browse.bucket}
          onPick={(name) => void browseCategory(name)}
        />
      ) : null}

      {usable.length && isBrowsing && browse.bucket ? <SubBar /> : null}

      {usable.length && !isBrowsing ? (
        <div className="chips" style={{ marginBottom: 14 }}>
          <button
            type="button"
            className={`chip ${siteFilter === null ? 'active' : ''}`}
            onClick={() => setSiteFilter(null)}
          >
            全部站点
            <span className="chip-count">{merged.length}</span>
          </button>
          {source.map((r) => (
            <button
              key={r.siteKey}
              type="button"
              className={`chip ${siteFilter === r.siteKey ? 'active' : ''}`}
              onClick={() => setSiteFilter(siteFilter === r.siteKey ? null : r.siteKey)}
              title={r.ok ? `用时 ${r.ms}ms` : r.message}
            >
              <span className={`dot ${r.ok && r.list.length ? 'ok' : r.ok ? '' : 'bad'}`} />
              {r.siteName}
              <span className="chip-count">{r.list.length}</span>
            </button>
          ))}
        </div>
      ) : null}

      {isBrowsing && browse.bucket ? (
        <PullToRefresh
          key={JSON.stringify([browse.bucket, browse.sub])}
          disabled={browse.running}
          refreshing={browse.running && browse.page > 0}
          onRefresh={refresh}
        >
          {cards}
        </PullToRefresh>
      ) : cards}

      {sentinelVisible ? (
        <div className="load-more" ref={sentinelRef}>
          {browse.error ? (
            <>
              <span className="text-3 fs-13">{browse.page ? '下一页' : ''}加载失败：{browse.error}</span>
              <button type="button" className="btn" onClick={browse.page ? () => void browseMore(merged) : refresh}>
                <Icon name="refresh" size={13} />
                重试
              </button>
            </>
          ) : browse.loadingMore ? (
            <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
              <span className="spin" />
              正在加载第 {browse.page + 1} / {browse.pageCount} 页…
            </span>
          ) : browse.page < browse.pageCount ? (
            <span className="text-3 fs-13">向下滚动自动加载 · 第 {browse.page} / {browse.pageCount} 页</span>
          ) : (
            <span className="text-3 fs-13">已经到底了 · 共 {browse.page} 页</span>
          )}
        </div>
      ) : null}

      {!busy && source.length && failedSites.length ? (
        <details className="failed-sites">
          <summary>
            {failedSites.length} 个站点没有返回结果
            <span className="text-3 fs-12">（点开看原因）</span>
          </summary>
          <div className="list">
            {failedSites.map((r) => (
              <div className="list-row" key={r.siteKey}>
                <div className="list-row-main">
                  <div className="list-row-title">{r.siteName}</div>
                  <div className="list-row-sub">{r.message}</div>
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}

/** 大类下有多少个站点能查（一个站点可能在多个子分类里出现，要去重） */
function bucketSites(bucket: CategoryBucket | undefined): number {
  if (!bucket) return 0
  return new Set(bucket.subs.flatMap((s) => s.sites.map((x) => x.siteKey))).size
}

/** 目录页的副标题：说明有多少个站点能读出来分类 */
function BrowseSub(): JSX.Element {
  const categories = useApp((s) => s.categories)
  const browse = useApp((s) => s.browse)
  if (browse.bucket) {
    const bucket = categories.find((c) => c.name === browse.bucket)
    const picked = browse.sub
      ? (bucket?.subs.filter((s) => s.name === browse.sub) ?? [])
      : (bucket?.subs ?? [])
    const siteCount = new Set(picked.flatMap((s) => s.sites.map((x) => x.siteKey))).size
    return (
      <>
        「{browse.bucket}
        {browse.sub ? ` · ${browse.sub}` : ''}」· 来自 {siteCount} 个站点 · 累计{' '}
        {browse.results.reduce((n, r) => n + r.list.length, 0)} 条
      </>
    )
  }
  return <>按类型浏览各个影视源的内容，选一个分类开始</>
}

/** 选中大类之后，在它下面再列一排子分类 */
function SubBar(): JSX.Element | null {
  const categories = useApp((s) => s.categories)
  const browse = useApp((s) => s.browse)
  const browseCategory = useApp((s) => s.browseCategory)

  const bucket = categories.find((c) => c.name === browse.bucket)
  if (!bucket || bucket.subs.length < 2) return null

  return (
    <div className="chips sub-bar">
      <button
        type="button"
        className={`chip ${browse.sub ? '' : 'active'}`}
        onClick={() => void browseCategory(bucket.name, '')}
      >
        全部
      </button>
      {bucket.subs.map((s) => (
        <button
          key={s.name}
          type="button"
          className={`chip ${browse.sub === s.name ? 'active' : ''}`}
          title={`${s.sites.length} 个站点里有这个子分类`}
          onClick={() => void browseCategory(bucket.name, s.name)}
        >
          {s.name}
          <span className="chip-count">{s.sites.length}</span>
        </button>
      ))}
    </div>
  )
}

function CategoryBar({
  categories,
  loading,
  active,
  onPick
}: {
  categories: CategoryBucket[]
  loading: boolean
  active: string
  onPick: (name: string) => void
}): JSX.Element {
  if (loading && !categories.length) {
    return (
      <div className="cat-bar">
        <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
          <span className="spin" /> 正在读取各站点的分类…
        </span>
      </div>
    )
  }
  if (!categories.length) {
    return (
      <div className="cat-bar">
        <span className="text-3 fs-13">
          没有读到分类目录。请到「影视源」页测试站点是否返回分类。
        </span>
      </div>
    )
  }
  return (
    <div className="cat-grid">
      {categories.map((c) => (
        <button
          key={c.name}
          type="button"
          className={`cat-card ${active === c.name ? 'active' : ''}`}
          onClick={() => onPick(c.name)}
        >
          <span className="cat-name">{c.name}</span>
          <span className="cat-meta">
            {bucketSites(c)} 个源 · {c.subs.length} 个子分类
          </span>
        </button>
      ))}
    </div>
  )
}

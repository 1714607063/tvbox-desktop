import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import type { Vod } from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, findSourceGroup, libraryKey, toFavoriteInput, useApp } from '@/store/useApp'
import { pickPlayableLine } from '@/utils/media'

/** 从列表页/收藏/历史里先凑出来的一份「已知信息」，用来把详情页的头几秒填满 */
interface PreviewInfo {
  name: string
  pic?: string
  remarks?: string
  score?: string
}

export function Detail(): JSX.Element {
  const { siteKey = '', vodId = '' } = useParams()
  return <DetailView key={detailKey(siteKey, vodId)} initialSite={siteKey} initialId={vodId} />
}

function DetailView({ initialSite, initialId }: { initialSite: string; initialId: string }): JSX.Element {
  const [selected, setSelected] = useState<Vod>()
  const [pending, setPending] = useState<Vod>()
  const siteKey = selected?.siteKey ?? initialSite
  const vodId = selected?.vod_id ?? initialId
  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const notify = useApp((s) => s.notify)
  const searchResults = useApp((s) => s.search.results)
  const browseResults = useApp((s) => s.browse.results)
  const filterCommentary = useApp((s) => s.settings?.filterCommentary ?? true)
  const favorites = useApp((s) => s.favorites)
  const history = useApp((s) => s.history)
  const toggleFavorite = useApp((s) => s.toggleFavorite)

  /**
   * 从搜索页点进来时数据在 search.results，从分类浏览点进来时在 browse.results。
   * 两个都要看，否则分类浏览进来的详情页既拿不到片源列表、也没有可用的已知信息。
   */
  const crossResults = useMemo(() => {
    const hasSite = (rs: typeof searchResults): boolean => rs.some((r) => r.siteKey === initialSite)
    if (hasSite(searchResults)) return searchResults
    if (hasSite(browseResults)) return browseResults
    return searchResults
  }, [searchResults, browseResults, initialSite])

  const [favoriteBusy, setFavoriteBusy] = useState(false)

  const initialDetail = details[detailKey(initialSite, initialId)]
  const detail = selected ? details[detailKey(siteKey, vodId)] : initialDetail
  const site = sites.find((s) => s.key === siteKey)
  const favorited = favorites.some((f) => libraryKey(f.siteKey, f.vodId) === libraryKey(siteKey, vodId))

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [lineIndex, setLineIndex] = useState(0)
  const [descOpen, setDescOpen] = useState(false)
  const [reversed, setReversed] = useState(false)

  /**
   * 点进来的那张卡上其实已经有片名、海报、备注了 —— 先拿它把详情页画出来。
   *
   * 详情要等一到三秒（一个站点一次请求），以前这段时间只有一个转圈，
   * 页面看上去像卡住了。搜索/分类的结果、收藏、观看历史都留着这些字段，
   * 按优先级找一遍；都没有（比如直接刷新详情页）才回退到骨架屏。
   */
  const preview = useMemo<PreviewInfo | null>(() => {
    for (const r of crossResults) {
      if (r.siteKey !== siteKey) continue
      const hit = r.list.find((v) => v.vod_id === vodId)
      if (hit) {
        return {
          name: hit.vod_name,
          pic: hit.vod_pic,
          remarks: hit.vod_remarks,
          score: hit.vod_score
        }
      }
    }
    const fav = favorites.find((f) => f.siteKey === siteKey && f.vodId === vodId)
    if (fav) return { name: fav.name, pic: fav.pic, remarks: fav.remarks, score: fav.score }
    for (const g of history) {
      const h = g.items.find((i) => i.siteKey === siteKey && i.vodId === vodId)
      if (h) return { name: h.name, pic: h.pic }
    }
    return null
  }, [crossResults, favorites, history, siteKey, vodId])

  useEffect(() => {
    let alive = true
    loadDetail(initialSite, initialId)
      .then((d) => {
        if (!alive) return
        // 默认选中第一条「地址看起来能直接播」的线路，避免落到分享页上黑屏
        setLineIndex(pickPlayableLine(d.lines))
        setLoading(false)
      })
      .catch((err: Error) => {
        if (alive) {
          setError(err.message)
          setLoading(false)
        }
      })
    return () => {
      alive = false
    }
  }, [initialSite, initialId, loadDetail])

  // 拿到新片源的选集后再一起切换，慢请求或失败不会清空当前详情。
  useEffect(() => {
    if (!pending) return
    let alive = true
    loadDetail(pending.siteKey, pending.vod_id)
      .then((next) => {
        if (!alive) return
        if (!next.lines.some((line) => line.episodes.length)) {
          throw new Error('该片源没有可播放的剧集')
        }
        setSelected(pending)
        setLineIndex(pickPlayableLine(next.lines))
      })
      .catch((err: Error) => {
        if (alive) notify(`换源失败：${err.message}`, 'warn')
      })
      .finally(() => {
        if (alive) setPending(undefined)
      })
    return () => { alive = false }
  }, [pending, loadDetail, notify])

  const line = detail?.lines[lineIndex]
  const episodes = useMemo(
    () => (line ? (reversed ? [...line.episodes].reverse() : line.episodes) : []),
    [line, reversed]
  )

  // 以进入详情页时的影片分组，换源时只改变高亮，卡片顺序保持不变。
  const sources = useMemo(() => {
    if (!initialDetail) return []
    const siteNames = new Map(sites.map((s) => [s.key, s.name]))
    return findSourceGroup(
      crossResults,
      { siteKey: initialSite, vodId: initialId, vodName: initialDetail.vod_name },
      siteNames,
      filterCommentary
    )
  }, [crossResults, initialDetail, initialSite, initialId, sites, filterCommentary])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-head">
          <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
            <Icon name="chevron-left" size={14} /> 返回
          </button>
          <span className="text-3 fs-12">
            {site?.name ?? siteKey}
            {site?.sourceName ? ` · ${site.sourceName}` : ''}
          </span>
        </div>

        <div className="detail-hero">
          <Poster src={preview?.pic} name={preview?.name ?? ''} className="poster-detail" />
          <div className="detail-info">
            <h1 className="detail-title">
              {preview?.name ?? <span className="skeleton sk-title" />}
            </h1>
            <div className="detail-meta">
              {preview?.score && Number(preview.score) > 0 ? (
                <span className="detail-score">{Number(preview.score).toFixed(1)}</span>
              ) : null}
              {preview?.remarks ? <span className="tag tag-outline">{preview.remarks}</span> : null}
            </div>
            <div className="detail-pending">
              <span className="spin" /> 正在获取线路与剧集…
            </div>
          </div>
        </div>

        <div className="section">
          <div className="section-head">
            <div className="section-title">选集</div>
            <span className="text-3 fs-12">正在获取剧集列表…</span>
          </div>
          <div className="episode-grid">
            {Array.from({ length: 24 }, (_, i) => (
              <span key={i} className="skeleton sk-ep" />
            ))}
          </div>
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">影片详情</div>
            <div className="page-sub">{site?.name ?? siteKey}</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="获取详情失败"
          desc={error}
          actions={
            <>
              <button type="button" className="btn" onClick={() => navigate(-1)}>
                返回
              </button>
              <Link className="btn" to="/sites">
                检查影视源
              </Link>
            </>
          }
        />
      </div>
    )
  }

  if (!detail) return <div className="page" />

  const meta = [
    detail.vod_year,
    detail.vod_area,
    detail.type_name,
    detail.vod_remarks
  ].filter(Boolean)

  return (
    <div className="page">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="text-3 fs-12">
          {detail.siteName}
          {site?.sourceName ? ` · ${site.sourceName}` : ''}
        </span>
      </div>

      <div className="detail-hero">
        <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-detail" />
        <div className="detail-info">
          <h1 className="detail-title">{detail.vod_name}</h1>
          <div className="detail-meta">
            {detail.vod_score && Number(detail.vod_score) > 0 ? (
              <span className="detail-score">{Number(detail.vod_score).toFixed(1)}</span>
            ) : null}
            {meta.map((m) => (
              <span key={m} className="tag tag-outline">
                {m}
              </span>
            ))}
          </div>

          {detail.vod_director || detail.vod_actor ? (
            <div className="detail-crew">
              {detail.vod_director ? (
                <div>
                  <span className="text-3">导演</span> {detail.vod_director}
                </div>
              ) : null}
              {detail.vod_actor ? (
                <div>
                  <span className="text-3">主演</span> {detail.vod_actor}
                </div>
              ) : null}
            </div>
          ) : null}

          {detail.vod_content ? (
            <div className={`detail-desc ${descOpen ? 'open' : ''}`}>
              {detail.vod_content}
              <button type="button" className="detail-desc-toggle" onClick={() => setDescOpen((v) => !v)}>
                {descOpen ? '收起' : '展开'}
              </button>
            </div>
          ) : null}

          {detail.lines.length ? (
            <div className="detail-actions">
              <Link
                className="btn btn-primary"
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/0`}
              >
                <Icon name="play" size={15} /> 立即播放
              </Link>
              <button
                type="button"
                className={`btn${favorited ? ' btn-ghost' : ''}`}
                disabled={favoriteBusy}
                onClick={() => {
                  setFavoriteBusy(true)
                  void toggleFavorite(toFavoriteInput(detail)).finally(() => setFavoriteBusy(false))
                }}
              >
                <Icon name="star" size={15} />
                {favorited ? '已收藏' : '收藏'}
              </button>
              <span className="text-3 fs-12">
                共 {detail.lines.length} 条线路，{detail.lines.reduce((n, l) => n + l.episodes.length, 0)} 个剧集
              </span>
            </div>
          ) : (
            <div className="banner banner-warn" style={{ marginTop: 8 }}>
              这个站点没有返回可播放的剧集地址，换一个来源试试。
            </div>
          )}

          {sources.length > 1 ? (
            <div className="detail-alts">
              <span className="text-3 fs-12">还有 {sources.length - 1} 个片源</span>
              <Link className="detail-alts-jump" to="#source-picker" onClick={(e) => {
                e.preventDefault()
                document.getElementById('source-picker')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }}>
                在下面选一个片源
              </Link>
            </div>
          ) : null}
        </div>
      </div>

      {sources.length > 1 ? (
        <div className="section" id="source-picker">
          <div className="section-head">
            <div className="section-title">选择片源</div>
            <span className="text-3 fs-12">
              同一部影片在 {sources.length} 个站点上都有，点击可切换片源
            </span>
          </div>
          <div className="source-list">
            {sources.map((v) => {
              const active = v.siteKey === siteKey && v.vod_id === vodId
              const switching = pending?.siteKey === v.siteKey && pending.vod_id === v.vod_id
              return (
                <button
                  key={detailKey(v.siteKey, v.vod_id)}
                  type="button"
                  className={`source-item${active ? ' active' : ''}`}
                  aria-pressed={active}
                  aria-busy={switching}
                  disabled={switching}
                  onClick={() => setPending(active ? undefined : v)}
                >
                  <span className={`source-icon ${active ? 'on' : ''}`}>
                    {switching ? <span className="spin" /> : <Icon name={active ? 'check' : 'play'} size={14} />}
                  </span>
                  <span className="source-main">
                    <span className="source-name">
                      {v.siteName}
                      {active ? <span className="tag tag-accent">正在看</span> : null}
                    </span>
                    <span className="source-sub">
                      {v.vod_remarks || (active ? '当前来源' : '点一下切到这个来源')}
                      {v.vod_name && v.vod_name !== detail.vod_name ? (
                        <span className="source-alias">该源片名：{v.vod_name}</span>
                      ) : null}
                    </span>
                  </span>
                  {active ? null : (
                    <span className="source-go">
                      切换 <Icon name="chevron-right" size={13} />
                    </span>
                  )}
                </button>
              )
            })}
          </div>
        </div>
      ) : null}

      {detail.lines.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">选集</div>
            <button type="button" className="btn btn-sm" onClick={() => setReversed((v) => !v)}>
              <Icon name="filter" size={13} /> {reversed ? '正序' : '倒序'}
            </button>
          </div>

          {detail.lines.length > 1 ? (
            <div className="chips">
              {detail.lines.map((l, i) => (
                <button
                  key={`${l.name}-${i}`}
                  type="button"
                  className={`chip ${i === lineIndex ? 'active' : ''}`}
                  onClick={() => setLineIndex(i)}
                >
                  {l.name}
                  <span className="chip-count">{l.episodes.length}</span>
                </button>
              ))}
            </div>
          ) : null}

          <div className="episode-grid">
            {episodes.map((ep) => (
              <Link
                key={`${ep.index}-${ep.url}`}
                className="episode"
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${ep.index}`}
                title={ep.name}
              >
                {ep.name}
              </Link>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

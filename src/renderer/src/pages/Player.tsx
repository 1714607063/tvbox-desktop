import type Artplayer from 'artplayer'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, type Location } from 'react-router-dom'
import type { ParseResult, Vod } from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { AiSummary } from '@/components/AiSummary'
import { DanmuBar } from '@/components/DanmuBar'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, findSourceGroup, useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'
import { isDirectMedia, pickPlayableLine, pickSourceEpisode } from '@/utils/media'

interface SelectedSource {
  route: Location
  siteKey: string
  vodId: string
  lineIndex: number
  epIndex: number
  resolved: ParseResult
  position: number
}

export function Player(): JSX.Element {
  const params = useParams()
  const route = useLocation()
  const initialSite = params.siteKey ?? ''
  const initialId = params.vodId ?? ''
  // 换源只在当前播放页生效。正常选集、前进或后退时仍按新路由播放。
  const [selection, setSelection] = useState<SelectedSource>()
  const [request, setRequest] = useState<{ route: Location; vod: Vod }>()
  const selected = selection?.route === route ? selection : undefined
  const pending = request?.route === route ? request.vod : undefined
  const siteKey = selected?.siteKey ?? initialSite
  const vodId = selected?.vodId ?? initialId
  const lineIndex = selected?.lineIndex ?? (Number(params.lineIndex) || 0)
  const epIndex = selected?.epIndex ?? (Number(params.epIndex) || 0)

  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const settings = useApp((s) => s.settings)
  const notify = useApp((s) => s.notify)
  const searchResults = useApp((s) => s.search.results)
  const runSearch = useApp((s) => s.runSearch)
  const recordHistory = useApp((s) => s.recordHistory)
  const filterCommentary = settings?.filterCommentary ?? true

  const containerRef = useRef<HTMLDivElement>(null)
  const artRef = useRef<Artplayer | null>(null)

  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [hint, setHint] = useState('')
  const [finding, setFinding] = useState(false)
  /** 正在向解析接口换地址 */
  const [resolving, setResolving] = useState(false)
  /** 这一次是靠哪条路换出的地址，或者为什么没换出来 */
  const [resolveNote, setResolveNote] = useState('')
  const [playback, setPlayback] = useState<{
    key: string
    url: string
    art: Artplayer
    danmu?: ParseResult['danmu']
  }>()

  const initialDetail = details[detailKey(initialSite, initialId)]
  const detail = selected ? details[detailKey(siteKey, vodId)] : initialDetail
  const site = sites.find((s) => s.key === siteKey)
  const line = detail?.lines[lineIndex]
  const episode = line?.episodes[epIndex]
  const playbackKey = JSON.stringify([siteKey, vodId, lineIndex, epIndex, episode?.url])
  const activePlayback = playback?.key === playbackKey ? playback : undefined
  const mediaUrl = activePlayback?.url ?? episode?.url ?? ''
  const referer = useMemo(() => {
    const api = site?.api ?? ''
    if (!/^https?:\/\//i.test(api)) return undefined
    try {
      return `${new URL(api).origin}/`
    } catch {
      return undefined
    }
  }, [site?.api])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    loadDetail(initialSite, initialId)
      .then(() => {
        if (alive) setLoading(false)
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

  // 先准备新片源，期间旧视频和侧栏保持可用。后一次点击或离开页面会使前一次请求失效。
  useEffect(() => {
    if (!pending || !episode) return
    let alive = true
    const { siteKey, vod_id: vodId } = pending
    const switchSource = async (): Promise<void> => {
      try {
        const next = await loadDetail(siteKey, vodId)
        if (!alive) return
        const target = pickSourceEpisode(next.lines, episode)
        if (!target) throw new Error('该片源没有当前集')
        const { lineIndex, epIndex } = target
        const line = next.lines[lineIndex]
        const resolved = await window.api.parse.resolve(line.episodes[epIndex].url, { siteKey, flag: line.name })
        if (!alive) return
        if (!resolved.ok || !resolved.url) throw new Error(resolved.error || '未获取到播放地址')
        setSelection({
          route, siteKey, vodId, lineIndex, epIndex, resolved,
          position: artRef.current?.currentTime ?? 0
        })
      } catch (err) {
        if (alive) notify(`换源失败：${(err as Error).message}`, 'warn')
      } finally {
        if (alive) setRequest(undefined)
      }
    }
    void switchSource()
    return () => { alive = false }
  }, [pending, episode, route, loadDetail, notify])

  // 换集时重建播放器实例：Artplayer 的 url 不支持热切换 hls 流。
  //
  // 很多采集站的线路给的不是直链，而是一个分享页地址（素博的 subyun 线路就是
  // https://play.xluuss.com/play/nelOoxJd 这种）。这种地址直接丢给 Artplayer 只会报错，
  // 所以先让主进程解析一遍：它通常自己读一遍那个页面就能拿到 m3u8，读不出来才问解析接口。
  useEffect(() => {
    const el = containerRef.current
    if (!el || !episode) return
    el.innerHTML = ''
    setHint('')
    setError('')
    setResolving(false)
    setResolveNote('')
    setPlayback(undefined)

    let alive = true
    let art: Artplayer | null = null
    let lastSaved = 0
    const raw = episode.url

    // 观看记录：进播放页就先记一条（position 0），之后由 timeupdate 定时刷新进度。
    // 用 5 秒节流，否则 timeupdate 每 250ms 触发一次会把 store 和磁盘写爆。
    const save = (force = false): void => {
      if (!art) return
      const now = Date.now()
      if (!force && now - lastSaved < 5000) return
      lastSaved = now
      void recordHistory({
        siteKey,
        siteName: site?.name ?? siteKey,
        vodId,
        name: detail?.vod_name ?? siteKey,
        pic: detail?.vod_pic,
        lineIndex,
        epIndex,
        epName: episode.name,
        position: Math.floor(art.currentTime || 0),
        duration: Number.isFinite(art.duration) ? Math.floor(art.duration) : 0
      })
    }

    const mount = (url: string, format?: string, danmu?: ParseResult['danmu']): void => {
      art = createArt(el, { url, format, referer, accent: settings?.accent })
      artRef.current = art
      setPlayback({ key: playbackKey, url, art, danmu })
      const position = selected?.position ?? 0
      if (position > 0) {
        art.once('video:canplay', () => {
          if (alive && art && position < art.duration) art.currentTime = position
        })
      }
      art.on('video:error', () => {
        setError('视频加载失败，可能是地址已失效、需要 Referer，或者需要解析接口。')
      })
      save(true)
      art.on('video:timeupdate', () => save())
      art.on('video:pause', () => save(true))
      art.on('video:ended', () => save(true))
    }

    const boot = async (): Promise<void> => {
      setResolving(!isDirectMedia(raw) || site?.protocol === 'js' || site?.protocol === 't4')
      try {
        const r = selected?.resolved ?? await window.api.parse.resolve(raw, { siteKey, flag: line?.name })
        if (!alive) return
        if (r.ok) {
          setResolveNote(
            r.direct
              ? ''
              : `「${r.parseName ?? '解析接口'}」换出了播放地址 · ${r.ms}ms`
          )
          mount(r.url, r.format, r.danmu)
        } else {
          setResolveNote(r.error ?? '没能换出播放地址')
          setError(r.error || '未获取到播放地址')
        }
      } catch (err) {
        if (alive) setError((err as Error).message)
      } finally {
        if (alive) setResolving(false)
      }
    }
    void boot()

    return () => {
      alive = false
      artRef.current = null
      art?.destroy(false)
    }
    // 两个站点可能给出相同的剧集编号，仍需按站点和线路重新解析。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playbackKey, line?.name, referer, settings?.accent])

  const openExternal = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      const result = await window.api.player.open(
        mediaUrl,
        `${detail?.vod_name ?? ''} ${episode.name}`.trim()
      )
      notify(`已交给外部播放器：${result.player.split(/[\\/]/).pop()}`, 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, mediaUrl, detail?.vod_name, notify])

  /** 把地址丢给系统默认浏览器 / 下载器 */
  const openInBrowser = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      await window.api.openExternal(mediaUrl)
      notify('已用系统默认浏览器打开这个地址', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, mediaUrl, notify])

  // 用进入播放页时的影片分组，换源后按钮位置不变，也能切回原站。
  const sources = useMemo(() => {
    if (!initialDetail) return []
    const siteNames = new Map(sites.map((s) => [s.key, s.name]))
    return findSourceGroup(
      searchResults,
      { siteKey: initialSite, vodId: initialId, vodName: initialDetail.vod_name },
      siteNames,
      filterCommentary
    )
  }, [searchResults, initialDetail, initialSite, initialId, sites, filterCommentary])

  /** 直接打开播放页（没走过搜索）时，按片名现搜一次来找其它片源 */
  const findSources = useCallback(async (): Promise<void> => {
    if (!detail?.vod_name) return
    setFinding(true)
    try {
      await runSearch(detail.vod_name)
    } finally {
      setFinding(false)
    }
  }, [detail?.vod_name, runSearch])

  // 只纠正外部链接的默认线路。侧栏换源已选好线路和集数，无需导航。
  const autoFixed = useRef('')
  useEffect(() => {
    if (selected || !detail || lineIndex !== 0 || epIndex !== 0) return
    const key = detailKey(siteKey, vodId)
    if (autoFixed.current === key) return
    if (isDirectMedia(detail.lines[0]?.episodes[0]?.url ?? '')) return
    const better = pickPlayableLine(detail.lines)
    if (better === 0) return
    autoFixed.current = key
    navigate(`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${better}/0`, {
      replace: true
    })
  }, [selected, detail, lineIndex, epIndex, siteKey, vodId, navigate])

  // 当前线路放不了、但另一条线路看起来是直链时，给一个一键切换的入口。
  // 这个 useMemo 必须在下面任何提前 return 之前，否则会打乱 hooks 顺序。
  const direct = isDirectMedia(episode?.url ?? '')
  const betterLine = useMemo(() => {
    if (direct || !detail) return -1
    const i = pickPlayableLine(detail.lines)
    return i !== lineIndex && isDirectMedia(detail.lines[i]?.episodes[0]?.url ?? '') ? i : -1
  }, [direct, detail, lineIndex])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-loading">
          <span className="spin" />
          正在准备播放…
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="无法播放"
          desc={error}
          actions={
            <button type="button" className="btn" onClick={() => navigate(-1)}>
              返回
            </button>
          }
        />
      </div>
    )
  }

  if (!detail || !episode) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="找不到这一集"
          desc="线路或剧集可能已经变更，回到详情页重新选择。"
          actions={
            <Link
              className="btn btn-primary"
              to={`/detail/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}`}
            >
              回到详情页
            </Link>
          }
        />
      </div>
    )
  }

  const episodes = line?.episodes ?? []
  const prev = epIndex > 0 ? epIndex - 1 : -1
  const next = epIndex < episodes.length - 1 ? epIndex + 1 : -1
  const goTo = (index: number): void => {
    navigate(
      `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${index}`
    )
  }

  return (
    <div className="page page-player">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="detail-title-inline" title={detail.vod_name}>
          {detail.vod_name}
        </span>
        <span className="text-3 fs-12">
          {line?.name} · {episode.name}
        </span>
      </div>

      <div className="player-layout">
        <div className="player-main">
          <div className="player-stage">
            <div ref={containerRef} className="player-stage-inner" />
            {resolving ? (
              <div className="player-stage-note">
                <span className="spin" />
                正在获取播放地址…
              </div>
            ) : null}
          </div>

          {/* 原地换源沿用本集的弹幕，导航到其他集时取消并重查。 */}
          <DanmuBar
            key={route.key} art={activePlayback?.art} embedded={activePlayback?.danmu}
            query={{
              title: initialDetail?.vod_name ?? detail.vod_name,
              year: initialDetail?.vod_year ?? detail.vod_year,
              episode: initialDetail?.lines[Number(params.lineIndex) || 0]?.episodes[Number(params.epIndex) || 0]?.name ?? episode.name
            }}
          />

          {!resolving && resolveNote ? (
            <div className="player-note">
              <Icon name="info" size={13} />
              {resolveNote}
            </div>
          ) : null}

          <div className="player-bar">
            <button
              type="button"
              className="btn btn-sm"
              disabled={prev < 0}
              onClick={() => goTo(prev)}
            >
              <Icon name="chevron-left" size={13} /> 上一集
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={next < 0}
              onClick={() => goTo(next)}
            >
              下一集 <Icon name="chevron-right" size={13} />
            </button>
            <span className="grow" />
            <button type="button" className="btn btn-sm" onClick={() => void openExternal()}>
              <Icon name="external" size={13} /> 外部播放器
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void navigator.clipboard.writeText(mediaUrl).then(
                  () => setHint('地址已复制到剪贴板'),
                  () => setHint('复制失败，可以手动选中下面的地址')
                )
              }}
            >
              <Icon name="link" size={13} /> 复制地址
            </button>
          </div>

          {error ? <div className="banner banner-danger">{error}</div> : null}

          {!direct && betterLine >= 0 ? (
            <div className="banner banner-info">
              这条线路放不出来时，可以试试
              <Link
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${betterLine}/0`}
              >
                「{detail.lines[betterLine].name}」
              </Link>
            </div>
          ) : null}

          {hint ? <div className="banner banner-info">{hint}</div> : null}

          <button
            type="button"
            className="player-url mono"
            title={`点击用系统默认浏览器打开：\n${mediaUrl}`}
            onClick={() => void openInBrowser()}
          >
            <span className="player-url-text">{mediaUrl}</span>
            <span className="player-url-go">
              <Icon name="external" size={12} />
              浏览器打开
            </span>
          </button>

          {/* key 带上集号：换集时直接重建组件，总结结果不会串到下一集 */}
          <AiSummary
            key={`${siteKey}/${vodId}/${lineIndex}/${epIndex}`}
            hasKey={(settings?.ai?.apiKey ?? '').trim().length > 0}
            getVideo={() => artRef.current?.video ?? null}
            input={{
              vodName: detail.vod_name,
              typeName: detail.type_name,
              year: detail.vod_year,
              area: detail.vod_area,
              actor: detail.vod_actor,
              director: detail.vod_director,
              score: detail.vod_score,
              remarks: detail.vod_remarks,
              content: detail.vod_content,
              epName: episode.name,
              epIndex,
              epTotal: episodes.length,
              lineName: line?.name
            }}
          />
        </div>

        <aside className="player-side">
          <div className="player-side-head">
            <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-side" />
            <div>
              <div className="player-side-title">{detail.vod_name}</div>
              <div className="text-3 fs-12">{line?.name}</div>
              <div className="text-3 fs-12">
                第 {epIndex + 1} / {episodes.length} 集
              </div>
            </div>
          </div>

          <div className="player-sources">
            <div className="player-side-label">
              <span>片源</span>
              {sources.length > 1 ? (
                <span className="text-3 fs-12">{sources.length} 个</span>
              ) : null}
            </div>
            {sources.length > 1 ? (
              <div className="source-chips">
                {sources.map((v) => {
                  const active = v.siteKey === siteKey && v.vod_id === vodId
                  const switching = pending?.siteKey === v.siteKey && pending.vod_id === v.vod_id
                  const title = v.vod_name && v.vod_name !== detail.vod_name
                    ? `${v.siteName}（该源片名：${v.vod_name}）`
                    : v.siteName
                  return (
                    <button
                      key={`${v.siteKey}/${v.vod_id}`}
                      type="button"
                      className={`chip chip-source${active ? ' active' : ''}`}
                      aria-pressed={active}
                      aria-busy={switching}
                      disabled={switching}
                      title={`${title} · ${active ? '正在看' : switching ? '正在切换' : '点一下换到这个源'}`}
                      onClick={() => setRequest(active ? undefined : { route, vod: v })}
                    >
                      {active ? <Icon name="check" size={12} /> : switching ? <span className="spin" /> : null}
                      {v.siteName}
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="player-sources-empty">
                <span className="text-3 fs-12">只找到这一个片源</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={finding}
                  onClick={() => void findSources()}
                >
                  {finding ? <span className="spin" /> : <Icon name="search" size={13} />} 找其它片源
                </button>
              </div>
            )}
          </div>

          <div className="player-episodes">
            {episodes.map((ep) => (
              <button
                key={`${ep.index}-${ep.url}`}
                type="button"
                className={`episode episode-sm ${ep.index === epIndex ? 'active' : ''}`}
                onClick={() => goTo(ep.index)}
                title={ep.name}
              >
                {ep.name}
              </button>
            ))}
          </div>
        </aside>
      </div>
    </div>
  )
}

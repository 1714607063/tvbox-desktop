import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { Icon } from './icons'

const HISTORY_KEY = 'tvbox.searchHistory'
const HISTORY_LIMIT = 10

function readSearchHistory(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]')
    if (!Array.isArray(saved)) return []
    return saved.filter((term) => typeof term === 'string' && term.trim()).slice(0, HISTORY_LIMIT)
  } catch {
    return []
  }
}

function SearchBox(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const input = useRef<HTMLInputElement>(null)
  const [keyword, setKeyword] = useState('')
  const [recent, setRecent] = useState(readSearchHistory)
  const [open, setOpen] = useState(false)

  // 从搜索页返回时把关键词带回输入框
  useEffect(() => {
    setOpen(false)
    if (location.pathname === '/search') {
      const wd = new URLSearchParams(location.search).get('wd') ?? ''
      setKeyword(wd)
    }
  }, [location])

  function saveHistory(terms: string[]): void {
    setRecent(terms)
    try {
      if (terms.length) localStorage.setItem(HISTORY_KEY, JSON.stringify(terms))
      else localStorage.removeItem(HISTORY_KEY)
    } catch {
      // 本地存储不可用时仍保留本次会话的搜索记录。
    }
  }

  function submit(value: string): void {
    const wd = value.trim()
    if (!wd) return
    // 只记录顶栏主动提交的词，播放器查找片源和路由回退不写入历史。
    saveHistory([wd, ...recent.filter((term) => term !== wd)].slice(0, HISTORY_LIMIT))
    setKeyword(wd)
    setOpen(false)
    navigate(`/search?wd=${encodeURIComponent(wd)}`)
  }

  return (
    <div
      className="search-box"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape' && open) {
          input.current?.focus()
          setOpen(false)
        } else if (e.key === 'Enter' && e.target === input.current) {
          submit(keyword)
        } else if (open && recent.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
          e.preventDefault()
          const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.search-history-term')]
          const index = items.findIndex((item) => item === e.target)
          const next = e.key === 'ArrowDown' ? index + 1 : index < 0 ? items.length - 1 : index - 1
          ;(items[next] ?? input.current)?.focus()
        }
      }}
    >
      <span className="search-icon">
        <Icon name="search" size={15} />
      </span>
      <input
        ref={input}
        value={keyword}
        aria-label="搜索影片、剧集、动漫"
        aria-controls={open ? 'search-history' : undefined}
        autoComplete="off"
        placeholder="搜索影片、剧集、动漫…（回车聚合全部站点）"
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={(e) => {
          setKeyword(e.target.value)
          setOpen(!e.target.value.trim())
        }}
      />

      {open ? (
        <section
          className="search-history"
          id="search-history"
          aria-label="搜索历史"
          onMouseDown={(e) => e.preventDefault()}
        >
          {recent.length ? (
            <>
              <div className="search-history-head">
                搜索历史
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label="清空搜索历史"
                  onClick={() => {
                    saveHistory([])
                    setOpen(false)
                  }}
                >
                  <Icon name="trash" size={13} /> 清空
                </button>
              </div>
              <div className="search-history-list">
                {recent.map((term) => (
                  <div className="search-history-row" key={term}>
                    <button
                      type="button"
                      className="search-history-term"
                      title={term}
                      onClick={() => submit(term)}
                    >
                      <Icon name="clock" size={15} />
                      <span className="truncate">{term}</span>
                    </button>
                    <button
                      type="button"
                      className="search-history-remove"
                      aria-label={`删除搜索记录「${term}」`}
                      title="删除这条记录"
                      onClick={() => {
                        input.current?.focus()
                        saveHistory(recent.filter((item) => item !== term))
                      }}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>
                ))}
              </div>
            </>
          ) : (
            <div className="search-history-empty">暂无搜索记录</div>
          )}
        </section>
      ) : null}
    </div>
  )
}

export function TopBar(): JSX.Element {
  const info = useApp((s) => s.info)
  const syncAll = useApp((s) => s.syncAll)
  const syncing = useApp((s) => s.syncing)
  const busy = Object.keys(syncing).length > 0

  return (
    <header className="topbar">
      <SearchBox />

      <div className="topbar-spacer" />

      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={busy}
        onClick={() => void syncAll()}
        title="重新拉取所有已启用的配置源"
      >
        {busy ? <span className="spin" /> : <Icon name="refresh" size={14} />} 同步配置
      </button>

      <span className="tag tag-outline mono" title={`用户数据目录：${info?.userData ?? ''}`}>
        v{info?.version ?? '0.1.0'}
      </span>
    </header>
  )
}

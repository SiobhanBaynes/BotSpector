import { useEffect, useState } from 'react'
import type { PrCommentThread, PrThreadId, CodeSnippet } from '../../../shared/types'
import { Markdown } from '../components/Markdown'

interface Props {
  github: boolean
  prId: number
  model: string
  /** Open (and scroll to) a file/line in the Files tab. */
  onOpenInFiles?: (path: string, line: number | null) => void
  onReviewChanged?: () => void
}

// Map Azure DevOps thread status values to a friendly label.
function statusLabel(status: string | null): string {
  switch ((status ?? '').toLowerCase()) {
    case 'active':
      return 'Active'
    case 'pending':
      return 'Pending'
    case 'fixed':
      return 'Resolved'
    case 'wontfix':
      return "Won't fix"
    case 'closed':
      return 'Closed'
    case 'bydesign':
      return 'By design'
    default:
      return 'Open'
  }
}

function statusClass(status: string | null): string {
  switch ((status ?? '').toLowerCase()) {
    case 'fixed':
    case 'closed':
    case 'bydesign':
      return 'resolved'
    case 'wontfix':
      return 'wontfix'
    case 'active':
    case 'pending':
      return 'open'
    default:
      return 'unknown'
  }
}

export function CommentsTab({
  github,
  prId,
  model,
  onOpenInFiles,
  onReviewChanged
}: Props): JSX.Element {
  const [threads, setThreads] = useState<PrCommentThread[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [explanations, setExplanations] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<Record<string, string | null>>({})
  const [code, setCode] = useState<Record<string, CodeSnippet | null>>({})
  const [showCode, setShowCode] = useState<Record<string, boolean>>({})
  const [replyText, setReplyText] = useState<Record<string, string>>({})
  const [createdFindingId, setCreatedFindingId] = useState<Record<string, string>>({})
  const [revision, setRevision] = useState(0)
  const posting = Object.values(busy).some((action) => action === 'reply' || action === 'status')

  useEffect(() => {
    let cancelled = false
    async function load(): Promise<void> {
      setLoading(true)
      setError(null)
      const res = await window.api.getPrComments(prId)
      if (cancelled) return
      setLoading(false)
      if (res.ok) setThreads(res.data)
      else setError(res.error)
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [prId, revision])

  function setThreadBusy(id: PrThreadId, key: string | null): void {
    setBusy((b) => ({ ...b, [id]: key }))
  }

  async function explain(thread: PrCommentThread): Promise<void> {
    setThreadBusy(thread.id, 'explain')
    setError(null)
    const commentText = thread.comments.map((c) => `${c.author}: ${c.content}`).join('\n\n')
    const res = await window.api.explainPrComment(
      prId,
      thread.outdated ? null : thread.filePath,
      thread.outdated || thread.leftSide ? null : thread.line,
      commentText,
      model
    )
    setThreadBusy(thread.id, null)
    if (res.ok) setExplanations((x) => ({ ...x, [thread.id]: res.data }))
    else setError(res.error)
  }

  async function viewCode(thread: PrCommentThread): Promise<void> {
    if (!thread.filePath) return
    if (showCode[thread.id]) {
      setShowCode((s) => ({ ...s, [thread.id]: false }))
      return
    }
    if (code[thread.id]) {
      setShowCode((s) => ({ ...s, [thread.id]: true }))
      return
    }
    setThreadBusy(thread.id, 'code')
    setError(null)
    const res = await window.api.getCodeSnippet(prId, thread.filePath, thread.line)
    setThreadBusy(thread.id, null)
    if (res.ok) {
      setCode((c) => ({ ...c, [thread.id]: res.data }))
      setShowCode((s) => ({ ...s, [thread.id]: true }))
    } else setError(res.error)
  }

  async function reply(thread: PrCommentThread): Promise<void> {
    const text = (replyText[thread.id] ?? '').trim()
    if (!text || posting) return
    setThreadBusy(thread.id, 'reply')
    setError(null)
    const res = await window.api.replyToPrComment(prId, thread.id, text)
    setThreadBusy(thread.id, null)
    if (res.ok) {
      setThreads(res.data)
      setExplanations((x) => ({ ...x, [thread.id]: '' }))
      setReplyText((r) => ({ ...r, [thread.id]: '' }))
      if (github) onReviewChanged?.()
    } else setError(res.error)
  }

  async function toggleResolved(thread: PrCommentThread): Promise<void> {
    const status = thread.status === 'fixed' ? 'active' : 'fixed'
    setThreadBusy(thread.id, 'status')
    setError(null)
    const result = await window.api.setGitHubThreadStatus(prId, thread.id, status)
    setThreadBusy(thread.id, null)
    if (!result.ok) {
      setError(result.error)
      return
    }
    setThreads((items) => items.map((item) => (item.id === thread.id ? { ...item, status } : item)))
    onReviewChanged?.()
  }

  async function createFinding(thread: PrCommentThread): Promise<void> {
    setThreadBusy(thread.id, 'finding')
    setError(null)
    const res = await window.api.createFindingFromPrComment(prId, thread.id, model)
    setThreadBusy(thread.id, null)
    if (res.ok) {
      setCreatedFindingId((m) => ({ ...m, [thread.id]: res.data.publicId }))
      onReviewChanged?.()
    } else setError(res.error)
  }

  const grouped = new Set(github ? threads.flatMap((t) => t.githubReview?.threadIds ?? []) : [])
  const byId = new Map(threads.map((t) => [t.id, t]))
  return (
    <div className="ado-comments-tab">
      {github && (
        <div className="row">
          <button
            className="btn"
            disabled={loading || posting}
            onClick={() => {
              setCode({})
              setShowCode({})
              setExplanations({})
              setRevision((value) => value + 1)
            }}
          >
            Refresh comments
          </button>
          <span className="muted small">Posting requires Pull requests: Read and write.</span>
        </div>
      )}
      {loading && (
        <div className="banner info reviewing-banner">
          <span className="spinner" /> Loading {github ? 'GitHub' : 'Azure DevOps'} comments…
        </div>
      )}
      {error && <div className="banner err">{error}</div>}
      {!loading && threads.length === 0 && !error && (
        <div className="empty">No comment threads on this pull request yet.</div>
      )}

      {threads.map((t) => {
        if (grouped.has(t.id)) return null
        if (!github || !t.githubReview) return renderThread(t)
        const { state, threadIds } = t.githubReview
        const summary = t.comments[0]
        const items = threadIds.flatMap((id) => byId.get(id) ?? [])
        const unresolved = items.filter((item) => item.status === 'active').length
        const label = {
          APPROVED: 'Approved',
          CHANGES_REQUESTED: 'Requested changes',
          COMMENTED: 'Commented',
          DISMISSED: 'Dismissed'
        }[state]
        const header = (
          <>
            <strong>{summary.author}</strong> ·{' '}
            <span className={`review-decision ${state}`}>{label}</span>
            {summary.date && (
              <span className="muted small"> · {new Date(summary.date).toLocaleString()}</span>
            )}
            {items.length > 0 && (
              <span className="small">
                {' '}
                · {items.length} {items.length === 1 ? 'comment' : 'comments'}
                {items.every((item) => item.status != null) && ` · ${unresolved} unresolved`}
              </span>
            )}
          </>
        )
        if (!items.length && !summary.content.trim())
          return (
            <div className="github-review-group" key={t.id}>
              {header}
            </div>
          )
        return (
          <details className="github-review-group" key={t.id} open>
            <summary>{header}</summary>
            {summary.content.trim() && renderThread(t)}
            {items.map(renderThread)}
          </details>
        )
      })}
    </div>
  )

  function renderThread(t: PrCommentThread): JSX.Element {
    const general = github && !t.filePath
    const review = typeof t.id === 'string' && t.id.startsWith('review:')
    const tBusy = busy[t.id] ?? null
    const snippet = code[t.id]
    return (
      <div key={t.id} className="ado-thread">
        <div className="ado-thread-head">
          {(!github || t.status) && (
            <span className={`thread-pill ${statusClass(t.status)}`}>{statusLabel(t.status)}</span>
          )}
          {t.filePath ? (
            <span className="ado-thread-loc mono small">
              {t.filePath}
              {t.line ? `:${t.line}` : ''}
              {t.leftSide && ' (original)'}
              {t.outdated && ' (outdated)'}
            </span>
          ) : (
            <span className="muted small">{review ? 'Review summary' : 'General comment'}</span>
          )}
          {github && t.filePath && t.status && (
            <>
              <span className="spacer" />
              <button
                className="btn small-btn"
                disabled={loading || posting || tBusy !== null}
                onClick={() => void toggleResolved(t)}
              >
                {tBusy === 'status' ? 'Updating…' : t.status === 'fixed' ? 'Reopen' : 'Resolve'}
              </button>
            </>
          )}
        </div>

        <div className="ado-thread-comments">
          {t.comments.map((c, i) => (
            <div key={i} className="ado-comment">
              <div className="ado-comment-meta small muted">
                <span className="ado-comment-author">{c.author}</span>
                {c.date && <span> · {new Date(c.date).toLocaleString()}</span>}
              </div>
              <div className="ado-comment-body markdown">
                <Markdown>{c.content}</Markdown>
              </div>
            </div>
          ))}
        </div>

        {showCode[t.id] && snippet && (
          <>
            <pre className="code-block">
              {snippet.lines.map((ln, i) => {
                const isTarget = ln.newLine !== null && ln.newLine === snippet.targetLine
                const sign = ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ' '
                const cls = `code-line ${ln.kind}${isTarget ? ' target' : ''}`
                return (
                  <div key={i} className={cls}>
                    <span className="ln">{ln.oldLine ?? ''}</span>
                    <span className="ln">{ln.newLine ?? ''}</span>
                    <span className="sign">{sign}</span>
                    <span className="lc">{ln.text === '' ? ' ' : ln.text}</span>
                  </div>
                )
              })}
            </pre>
            {!snippet.isDiff && (
              <div className="muted small">
                {github
                  ? 'Showing PR head content.'
                  : 'This file is unchanged in the PR — showing current content.'}
              </div>
            )}
          </>
        )}

        {explanations[t.id] && (
          <div className="explanation">
            <strong>In plain language</strong>
            <div className="markdown">
              <Markdown>{explanations[t.id]}</Markdown>
            </div>
          </div>
        )}

        <div className="ado-thread-reply">
          <textarea
            className="comment-editor"
            value={replyText[t.id] ?? ''}
            onChange={(e) => setReplyText((r) => ({ ...r, [t.id]: e.target.value }))}
            placeholder={
              general ? 'Write a new comment on the PR (not a threaded reply)…' : 'Write a reply…'
            }
            rows={2}
            disabled={tBusy !== null}
          />
          <div className="ado-thread-actions">
            <button className="btn" onClick={() => void explain(t)} disabled={tBusy !== null}>
              {tBusy === 'explain' ? '…' : 'Explain this comment'}
            </button>
            {t.filePath && !t.outdated && !t.leftSide && (
              <button className="btn" onClick={() => void viewCode(t)} disabled={tBusy !== null}>
                {tBusy === 'code' ? '…' : showCode[t.id] ? 'Hide code' : 'View code'}
              </button>
            )}
            {t.filePath && !t.outdated && onOpenInFiles && (
              <button
                className="btn"
                onClick={() => onOpenInFiles(t.filePath as string, t.leftSide ? null : t.line)}
              >
                Show in Files
              </button>
            )}
            {createdFindingId[t.id] ? (
              <span className="chat-finding-created small">
                ✓ Added finding {createdFindingId[t.id]}
              </span>
            ) : (
              <button
                className="btn"
                onClick={() => void createFinding(t)}
                disabled={tBusy !== null}
                title="Turn this reviewer's comment into a review finding you can track and address"
              >
                {tBusy === 'finding' ? 'Creating…' : '+ Create finding'}
              </button>
            )}
            <span className="spacer" />
            <button
              className="btn primary"
              onClick={() => void reply(t)}
              disabled={posting || loading || tBusy !== null || !(replyText[t.id] ?? '').trim()}
            >
              {tBusy === 'reply' ? 'Posting…' : general ? 'Post PR comment' : 'Reply'}
            </button>
          </div>
        </div>
      </div>
    )
  }
}

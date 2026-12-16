import { useEffect, useRef, useState } from 'react'
import type { ChangedFile, FileDiff } from '../../../shared/types'
import { DiffView } from '../components/DiffView'
import { Markdown } from '../components/Markdown'

export interface FileRequest {
  path: string
  line: number | null
  nonce: number
  finding?: { id: number; publicId: string }
}

interface Props {
  prId: number
  model: string
  /** External request to open (and scroll to) a specific file. */
  request?: FileRequest | null
  onPickLine: (line: number | null) => Promise<void>
  /** Pin a file's change to the chat composer and jump to the Chat tab. */
  onChatAbout?: (path: string) => void
}

export function FilesTab({ prId, model, request, onChatAbout, onPickLine }: Props): JSX.Element {
  const [savingLine, setSavingLine] = useState(false)
  async function choose(line: number | null): Promise<void> {
    setSavingLine(true)
    try {
      await onPickLine(line)
    } finally {
      setSavingLine(false)
    }
  }
  const [files, setFiles] = useState<ChangedFile[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [diffs, setDiffs] = useState<Record<string, FileDiff>>({})
  const [prefetched, setPrefetched] = useState(0)
  const [highlight, setHighlight] = useState<{ path: string; line: number | null } | null>(null)
  const [explanations, setExplanations] = useState<Record<string, string>>({})
  const [explaining, setExplaining] = useState<Record<string, boolean>>({})
  const fileRefs = useRef<Record<string, HTMLDivElement | null>>({})

  // Load the changed-file list as soon as this component mounts.
  useEffect(() => {
    let cancelled = false
    async function loadFiles(): Promise<void> {
      setLoading(true)
      setError(null)
      const res = await window.api.getChangedFiles(prId)
      if (cancelled) return
      setLoading(false)
      if (res.ok) setFiles(res.data)
      else setError(res.error)
    }
    void loadFiles()
    return () => {
      cancelled = true
    }
  }, [prId])

  // Background-prefetch every file's diff so expanding is instant.
  useEffect(() => {
    if (files.length === 0) return
    let cancelled = false
    async function prefetch(): Promise<void> {
      const pending = files.filter((file) => !file.diff)
      let count = files.length - pending.length
      setPrefetched(count)
      for (const f of pending) {
        if (cancelled) return
        const res = await window.api.getFileDiff(prId, f.path)
        if (cancelled) return
        if (res.ok) setDiffs((d) => ({ ...d, [f.path]: res.data }))
        count++
      }
      setPrefetched(count)
    }
    void prefetch()
    return () => {
      cancelled = true
    }
  }, [files, prId])

  async function ensureDiff(path: string): Promise<void> {
    if (diffs[path] || files.some((file) => file.path === path && file.diff)) return
    const res = await window.api.getFileDiff(prId, path)
    if (res.ok) setDiffs((d) => ({ ...d, [path]: res.data }))
    else setError(res.error)
  }

  // Respond to an external request to open a specific file (from a finding).
  useEffect(() => {
    if (!request || !files.length) return
    const { line } = request
    const name = request.path.replace(/^\/+/, '')
    const file =
      files.find((f) => f.path.replace(/^\/+/, '') === name) ??
      files.find((f) => f.previousPath === name)
    if (!file) {
      setError(`${request.path} is not in the changed files for this PR.`)
      return
    }
    const { path } = file
    setError(null)
    setOpen((o) => ({ ...o, [path]: true }))
    setHighlight({ path, line })
    void ensureDiff(path)
    const t = setTimeout(() => {
      const file = fileRefs.current[path]
      const target = line ? file?.querySelector('.code-line.target') : null
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      else file?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 120)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.nonce, files])

  async function toggle(path: string): Promise<void> {
    const isOpen = !!open[path]
    setOpen((o) => ({ ...o, [path]: !isOpen }))
    if (!isOpen) await ensureDiff(path)
  }

  async function explainChange(path: string): Promise<void> {
    setExplaining((e) => ({ ...e, [path]: true }))
    setError(null)
    const res = await window.api.explainFileChange(prId, path, model)
    setExplaining((e) => ({ ...e, [path]: false }))
    if (res.ok) setExplanations((x) => ({ ...x, [path]: res.data }))
    else setError(res.error)
  }

  const prefetchDone = files.length > 0 && prefetched >= files.length

  return (
    <div className="files-tab">
      {loading && (
        <div className="banner info reviewing-banner">
          <span className="spinner" /> Loading changed files…
        </div>
      )}
      {error && <div className="banner err">{error}</div>}
      {!loading && files.length === 0 && !error && (
        <div className="empty">No changed files found for this pull request.</div>
      )}

      {files.length > 0 && !prefetchDone && (
        <div className="muted small prefetch-note">
          <span className="spinner" /> Loading diffs in background ({prefetched}/{files.length})…
        </div>
      )}

      {files.map((f) => {
        const diff = f.diff ?? diffs[f.path]
        const picking =
          request?.finding && request.path.replace(/^\/+/, '') === f.path.replace(/^\/+/, '')
            ? request.finding
            : null
        const hl = highlight?.path === f.path ? highlight.line : null
        return (
          <div
            key={f.path}
            className="file-item"
            ref={(el) => {
              fileRefs.current[f.path] = el
            }}
          >
            <div className="file-head" onClick={() => toggle(f.path)}>
              <span className="expander">{open[f.path] ? '▾' : '▸'}</span>
              <span className={`change-badge ${f.changeType.toLowerCase().replace(/[^a-z]/g, '')}`}>
                {changeLabel(f.changeType)}
              </span>
              <span className="file-path mono">
                {f.previousPath ? `${f.previousPath} → ${f.path}` : f.path}
              </span>
              {diff && (
                <span className="file-stat">
                  <span className="stat-add">+{diff.added}</span>{' '}
                  <span className="stat-del">−{diff.removed}</span>
                </span>
              )}
            </div>
            {open[f.path] && (
              <div className="file-diff">
                <div className="file-diff-actions">
                  {onChatAbout && (
                    <button className="btn small-btn" onClick={() => onChatAbout(f.path)}>
                      💬 Chat about this change
                    </button>
                  )}
                  <button
                    className="btn small-btn"
                    onClick={() => void explainChange(f.path)}
                    disabled={!!explaining[f.path] || !!diff?.unavailable}
                  >
                    {explaining[f.path] ? 'Explaining…' : 'Explain this change'}
                  </button>
                </div>
                {explanations[f.path] && (
                  <div className="explanation">
                    <strong>In plain language</strong>
                    <div className="markdown">
                      <Markdown>{explanations[f.path]}</Markdown>
                    </div>
                  </div>
                )}
                {!diff && (
                  <div className="muted small">
                    <span className="spinner" /> Loading diff…
                  </div>
                )}
                {diff?.unavailable && <div className="muted small">{diff.unavailable}</div>}
                {picking && (
                  <div className="ado-panel-row">
                    <span>
                      {savingLine
                        ? 'Saving…'
                        : diff &&
                            !diff.lines.some(
                              (row) => (diff.leftSide ? row.oldLine : row.newLine) != null
                            )
                          ? 'No selectable lines in this diff.'
                          : `Choose an underlined line number for ${picking.publicId}.`}
                    </span>
                    <button
                      className="btn small-btn"
                      disabled={savingLine}
                      onClick={() => void choose(null)}
                    >
                      Cancel
                    </button>
                  </div>
                )}
                {diff && !diff.unavailable && diff.lines.length === 0 && (
                  <div className="muted small">No line changes (metadata or rename only).</div>
                )}
                {diff && diff.lines.length > 0 && (
                  <DiffView
                    lines={diff.lines}
                    highlightNewLine={hl}
                    leftSide={diff.leftSide}
                    onPickLine={!savingLine && picking ? choose : undefined}
                  />
                )}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

function changeLabel(changeType: string): string {
  const t = changeType.toLowerCase()
  if (t.includes('add')) return 'Added'
  if (t.includes('delete')) return 'Deleted'
  if (t.includes('rename')) return 'Renamed'
  if (t.includes('edit')) return 'Edited'
  return changeType
}

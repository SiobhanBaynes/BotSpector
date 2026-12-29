import { useCallback, useEffect, useState } from 'react'
import type {
  CopilotModel,
  Finding,
  FindingStatus,
  GitHubReviewDraft,
  GitHubPrAction,
  GitHubReviewEvent,
  PendingGitHubReview,
  OpenCodeHandoff,
  PostedComment,
  PrAdoDetails,
  PinnedChange,
  PullRequest,
  Review,
  ReviewDepth,
  ReviewScope,
  FollowUpSummary,
  ReviewStatus,
  ReviewSummary,
  Skill
} from '../../../shared/types'
import {
  FINDING_BUCKETS,
  defaultReviewScope,
  needsFindingLine,
  threadIsTerminal,
  unstagedDrafts,
  verifiedFixes
} from '../../../shared/types'
import { FindingCard } from '../components/FindingCard'
import { Markdown } from '../components/Markdown'
import { FilesTab, type FileRequest } from './FilesTab'
import { ChatTab } from './ChatTab'
import { CommentsTab } from './CommentsTab'

interface Props {
  github: boolean
  myIdentity: string
  prId: number
  defaultModel: string
  localCheckoutConfigured: boolean
  onBack: () => void
}

// localStorage keys for the remembered review-dialog choices,
// so a preference carries across PRs until the user resets it.
const REVIEW_MODELS_KEY = 'botspector.reviewModels'
const REVIEW_SKILL_KEY = 'botspector.reviewSkill'
const REVIEW_DEPTH_KEY = 'botspector.reviewDepth'

type StatusFilter = 'all' | FindingStatus
type Tab = 'review' | 'files' | 'comments' | 'chat'

export function ReviewDetail({
  github,
  myIdentity,
  prId,
  defaultModel,
  localCheckoutConfigured,
  onBack
}: Props): JSX.Element {
  const [pr, setPr] = useState<PullRequest | null>(null)
  const [review, setReview] = useState<Review | null>(null)
  const [reviewHistory, setReviewHistory] = useState<ReviewSummary[]>([])
  const lastRun = reviewHistory[0]
  const previousCommit = lastRun?.reviewedCommit
  const defaultScope = defaultReviewScope(pr, lastRun, review?.findings ?? [], myIdentity)
  const [scopeOverride, setDialogScope] = useState<ReviewScope | null>(null)
  const dialogScope = scopeOverride ?? defaultScope
  const [postedComments, setPostedComments] = useState<PostedComment[]>([])
  const [adoDetails, setAdoDetails] = useState<PrAdoDetails | null>(null)
  const [models, setModels] = useState<CopilotModel[]>([])
  const [skills, setSkills] = useState<Skill[]>([])
  const [selectedSkillId, setSelectedSkillId] = useState<string>(() => {
    try {
      return localStorage.getItem(REVIEW_SKILL_KEY) || 'general'
    } catch {
      return 'general'
    }
  })
  const [reviewDepth, setReviewDepth] = useState<ReviewDepth>(() => {
    try {
      return localStorage.getItem(REVIEW_DEPTH_KEY) === 'intensive' ? 'intensive' : 'quick'
    } catch {
      return 'quick'
    }
  })
  const [reviewing, setReviewing] = useState(false)
  const [resolving, setResolving] = useState(false)
  const [refreshingPr, setRefreshingPr] = useState(false)
  const [filesRevision, setFilesRevision] = useState(0)
  const [progress, setProgress] = useState<string>('')
  const [error, setError] = useState<string | null>(null)
  const [explanation, setExplanation] = useState<string | null>(null)
  const [explaining, setExplaining] = useState(false)
  const [explainProgress, setExplainProgress] = useState('')
  const [filter, setFilter] = useState<StatusFilter>('all')
  const [tab, setTab] = useState<Tab>('review')
  const [savingQueue, setSavingQueue] = useState(false)
  const [submittingReview, setSubmittingReview] = useState(false)
  const [locationChecks, setLocationChecks] = useState<
    Record<number, { head: string; error?: string }>
  >({})
  const [locating, setLocating] = useState(false)
  const [fileRequest, setFileRequest] = useState<FileRequest | null>(null)
  useEffect(() => {
    if (tab !== 'files') setFileRequest(null)
  }, [tab])
  const [pinnedChange, setPinnedChange] = useState<PinnedChange | null>(null)
  const [openCodeHandoffs, setOpenCodeHandoffs] = useState<OpenCodeHandoff[]>([])
  const [chatHistoryRefreshNonce, setChatHistoryRefreshNonce] = useState(0)
  const [findingFocus, setFindingFocus] = useState<{ id: number; nonce: number } | null>(null)
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false)
  const [dialogModels, setDialogModels] = useState<Set<string>>(() => {
    try {
      const saved = localStorage.getItem(REVIEW_MODELS_KEY)
      if (saved) {
        const ids = JSON.parse(saved) as string[]
        if (Array.isArray(ids)) return new Set(ids.filter((id) => typeof id === 'string'))
      }
    } catch {
      // ignore malformed storage
    }
    return new Set()
  })

  const openInFiles = useCallback((path: string, line: number | null) => {
    setTab('files')
    setFileRequest({ path, line, nonce: Date.now() })
  }, [])

  const chatAboutChange = useCallback((path: string) => {
    setPinnedChange({ kind: 'change', path, nonce: Date.now() })
    setTab('chat')
  }, [])

  const chatAboutFinding = useCallback((finding: Finding) => {
    setPinnedChange({
      kind: 'finding',
      findingId: finding.id,
      publicId: finding.publicId,
      title: finding.title,
      filePath: finding.filePath,
      line: finding.line,
      nonce: Date.now()
    })
    setTab('chat')
  }, [])

  const updateOpenCodeHandoff = useCallback(
    (handoff: OpenCodeHandoff, transcriptChanged = false) => {
      setOpenCodeHandoffs((handoffs) => [
        ...handoffs.filter((current) => current.findingId !== handoff.findingId),
        handoff
      ])
      if (transcriptChanged) setChatHistoryRefreshNonce((nonce) => nonce + 1)
    },
    []
  )

  const openFinding = useCallback((findingId: number) => {
    setFilter('all')
    setTab('review')
    setFindingFocus((current) => ({ id: findingId, nonce: (current?.nonce ?? 0) + 1 }))
  }, [])

  const openFindingFromChat = useCallback(
    (findingId: number) => {
      const finding = review?.findings.find((candidate) => candidate.id === findingId)
      if (finding) {
        setPinnedChange({
          kind: 'finding',
          findingId: finding.id,
          publicId: finding.publicId,
          title: finding.title,
          filePath: finding.filePath,
          line: finding.line,
          nonce: Date.now()
        })
      }
      openFinding(findingId)
    },
    [review, openFinding]
  )

  const refreshComments = useCallback(async () => {
    const res = await window.api.refreshComments(prId)
    if (!res.ok) {
      setError(res.error)
      return
    }
    if (res.data) setReview(res.data)
    const updated = await window.api.getPullRequest(prId)
    if (!updated.ok) {
      setError(updated.error)
      return
    }
    if (updated.data) {
      const { reviewStatus } = updated.data
      setPr((current) => (current?.id === prId ? { ...current, reviewStatus } : current))
    }
  }, [prId])

  const load = useCallback(async () => {
    const [prRes, reviewRes, postedRes, historyRes, handoffsRes] = await Promise.all([
      window.api.getPullRequest(prId),
      window.api.getReview(prId),
      window.api.getPostedComments(prId),
      window.api.getReviewHistory(prId),
      window.api.getOpenCodeHandoffs(prId)
    ])
    if (prRes.ok)
      setPr((current) =>
        current?.id === prId && prRes.data && current.githubReviewers
          ? { ...prRes.data, githubReviewers: current.githubReviewers }
          : prRes.data
      )
    if (postedRes.ok) setPostedComments(postedRes.data)
    if (historyRes.ok) setReviewHistory(historyRes.data)
    if (handoffsRes.ok) setOpenCodeHandoffs(handoffsRes.data)
    if (reviewRes.ok) {
      setReview(reviewRes.data)
      // If any comments were posted, refresh their thread status in the background.
      const hasPosted = reviewRes.data?.findings.some((f) => f.comment?.threadId != null)
      if (hasPosted) await refreshComments()
    }
  }, [prId, refreshComments])

  async function pickLine(line: number | null): Promise<void> {
    const finding = fileRequest?.finding
    if (!finding || !pr) return
    setError(null)
    if (line != null) {
      const result = await window.api.locateFindingLine(finding.id, line, pr.headCommit)
      if (!result.ok) {
        setError(result.error)
        return
      }
      await load()
    }
    setTab('review')
    setFindingFocus((current) => ({ id: finding.id, nonce: (current?.nonce ?? 0) + 1 }))
  }

  useEffect(() => {
    void load()
  }, [load])

  // Load the available Copilot models so the review dialog can list them.
  useEffect(() => {
    let active = true
    void window.api.copilotListModels().then((res) => {
      if (active && res.ok) setModels(res.data)
    })
    return () => {
      active = false
    }
  }, [])

  // Load the available review skills so the user can pick one to focus this run.
  useEffect(() => {
    let active = true
    void window.api.listSkills().then((res) => {
      if (active && res.ok) setSkills(res.data)
    })
    return () => {
      active = false
    }
  }, [])

  // Fetch live Azure DevOps state (status, draft, reviewer votes) separately so
  // its network latency doesn't hold up the main review load.
  useEffect(() => {
    let active = true
    if (github) {
      void window.api.refreshPullRequest(prId).then((res) => {
        if (!active) return
        if (res.ok) setPr(res.data)
        else setError(res.error)
      })
      return () => {
        active = false
      }
    }
    void window.api.getAdoDetails(prId).then((res) => {
      if (active && res.ok) setAdoDetails(res.data)
    })
    return () => {
      active = false
    }
  }, [prId, github])

  useEffect(() => {
    const unsub = window.api.onReviewProgress((p) => {
      if (p.prId === prId) setProgress(p.message)
    })
    return unsub
  }, [prId])

  // The agentic "Explain this PR" action reports progress as it reads the
  // changed files; surface it next to the button.
  useEffect(() => {
    const unsub = window.api.onExplainProgress((p) => {
      if (p.prId === prId) setExplainProgress(p.message)
    })
    return unsub
  }, [prId])

  // A review runs in the main process, so it keeps going even if we navigate
  // away and remount. Listen for its completion to reload the finished review.
  useEffect(() => {
    const unsub = window.api.onReviewDone((p) => {
      if (p.prId !== prId) return
      setReviewing(false)
      setProgress('')
      void load()
    })
    return unsub
  }, [prId, load])

  async function runReviewFromDialog(): Promise<void> {
    await runReview(Array.from(dialogModels), selectedSkillId, reviewDepth, dialogScope)
  }

  // Run a review directly with the default model (the split button's main
  // action) — no dialog. Uses the remembered/selected skill.
  async function runDefaultReview(): Promise<void> {
    const model = defaultModel || models[0]?.id
    if (!model) return
    await runReview([model], selectedSkillId, reviewDepth, defaultScope)
  }

  // Shared review execution used by both the split button's main action and the
  // options dialog. `chosen` with more than one model runs a panel review.
  async function runReview(
    chosen: string[],
    skillId: string,
    depth: ReviewDepth,
    scope: ReviewScope
  ): Promise<void> {
    if (chosen.length === 0) return
    // Remember this choice so it carries across PRs (reset restores defaults).
    try {
      localStorage.setItem(REVIEW_MODELS_KEY, JSON.stringify(chosen))
      localStorage.setItem(REVIEW_SKILL_KEY, skillId)
      localStorage.setItem(REVIEW_DEPTH_KEY, depth)
    } catch {
      // ignore storage failures
    }
    setReviewDialogOpen(false)
    setReviewing(true)
    setError(null)
    const isPanel = chosen.length > 1
    setProgress(
      isPanel
        ? `Starting ${depth} panel review (${chosen.length} reviewers)…`
        : `Starting ${depth} review…`
    )
    const res = isPanel
      ? await window.api.reviewPullRequestPanel(prId, chosen, skillId, depth, scope)
      : await window.api.reviewPullRequest(prId, chosen[0], skillId, depth, scope)
    setReviewing(false)
    setProgress('')
    if (res.ok) setReview(res.data)
    else setError(res.error)
    // Reload so the review-history section reflects every new pass.
    void load()
  }

  // Open the review dialog. Drops any remembered models that are no longer
  // available and, if nothing is left, seeds with the default model.
  function openReviewDialog(): void {
    setDialogScope(null)
    setDialogModels((prev) => {
      const available = new Set(models.map((m) => m.id))
      const kept = new Set(Array.from(prev).filter((id) => available.has(id)))
      if (kept.size > 0) return kept
      return new Set(defaultModel ? [defaultModel] : [])
    })
    setReviewDialogOpen(true)
  }

  function toggleDialogModel(id: string): void {
    setDialogModels((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  // Restore the dialog to the app defaults: the general skill and the default
  // model, clearing any remembered choice.
  function resetReviewDialog(): void {
    setDialogScope(null)
    setSelectedSkillId('general')
    setReviewDepth('quick')
    setDialogModels(new Set(defaultModel ? [defaultModel] : []))
    try {
      localStorage.removeItem(REVIEW_MODELS_KEY)
      localStorage.removeItem(REVIEW_SKILL_KEY)
      localStorage.removeItem(REVIEW_DEPTH_KEY)
    } catch {
      // ignore storage failures
    }
  }

  // Force-reload the PR summary and live Azure DevOps details. Useful when the
  // author has edited the title/description or updated votes and the app is
  // still showing the cached version.
  async function refreshPr(): Promise<void> {
    if (refreshingPr) return
    setRefreshingPr(true)
    setError(null)
    const [prRes, adoRes] = await Promise.all([
      window.api.refreshPullRequest(prId),
      github ? null : window.api.getAdoDetails(prId)
    ])
    setRefreshingPr(false)
    if (prRes.ok) {
      if (prRes.data) {
        setPr(prRes.data)
        if (github) setFilesRevision((revision) => revision + 1)
      }
    } else setError(prRes.error)
    if (adoRes?.ok) setAdoDetails(adoRes.data)
    if (hasPostedComments) await refreshComments()
  }

  async function changeGitHubState(action: GitHubPrAction, label: string): Promise<void> {
    if (!pr || refreshingPr || !window.confirm(`${label} on GitHub?\n\n#${pr.adoPrId} ${pr.title}`))
      return
    setRefreshingPr(true)
    setError(null)
    try {
      const result = await window.api.changeGitHubState(prId, pr.headCommit, action)
      if (result.ok) setPr({ ...result.data, githubReviewers: pr.githubReviewers })
      else setError(result.error)
    } finally {
      setRefreshingPr(false)
    }
  }

  async function explainPr(): Promise<void> {
    setExplaining(true)
    setError(null)
    setExplainProgress('Starting…')
    const res = await window.api.explainPrDescription(prId, defaultModel)
    setExplaining(false)
    setExplainProgress('')
    if (res.ok) setExplanation(res.data)
    else setError(res.error)
  }

  async function changeStatus(status: ReviewStatus): Promise<void> {
    setError(null)
    const res = await window.api.setReviewStatus(prId, status)
    if (res.ok) setPr(res.data)
    else setError(res.error)
  }

  async function castVote(vote: number): Promise<void> {
    setError(null)
    const res = await window.api.setVote(prId, vote)
    if (res.ok) {
      setAdoDetails(res.data)
      // Approving in ADO flips the BotSpector status to reviewed; reflect it.
      void load()
    } else setError(res.error)
  }

  async function changeAdoStatus(status: 'active' | 'abandoned'): Promise<void> {
    setError(null)
    const res = await window.api.setAdoStatus(prId, status)
    if (res.ok) setAdoDetails(res.data)
    else setError(res.error)
  }

  async function changeDraft(isDraft: boolean): Promise<void> {
    setError(null)
    const res = await window.api.setDraft(prId, isDraft)
    if (res.ok) setAdoDetails(res.data)
    else setError(res.error)
  }

  const hasPostedComments = (review?.findings ?? []).some((f) => f.comment?.threadId != null)

  async function replyToFinding(threadId: number, text: string): Promise<void> {
    const result = await window.api.replyToPrComment(
      prId,
      github ? `inline:${threadId}` : threadId,
      text
    )
    if (!result.ok) throw new Error(result.error)
  }

  const allFindings = review?.findings ?? []
  const followUp = lastRun?.settings?.followUp
  const newIds = new Set(
    followUp
      ? reviewHistory
          .filter(
            (run) =>
              run.settings?.followUp?.base === followUp.base &&
              run.reviewedCommit === lastRun.reviewedCommit
          )
          .flatMap((run) => run.createdFindings)
      : []
  )
  const total = allFindings.length

  const counts: Record<FindingStatus, number> = {
    open: 0,
    resolved: 0,
    dismissed: 0
  }
  for (const f of allFindings) counts[f.status]++

  const visible = allFindings.filter((f) => filter === 'all' || f.status === filter)
  const findingsByBucket = FINDING_BUCKETS.map((bucket) => ({
    bucket,
    items: visible.filter((f) => f.bucket === bucket)
  }))

  const stale =
    !!review && !!pr?.reviewedCommit && !!pr?.headCommit && pr.reviewedCommit !== pr.headCommit

  // Comments we posted in earlier reviews whose finding is no longer part of the
  // current review (e.g. after a re-review). These would otherwise be invisible,
  // so surface them with their thread status and conversation.
  const currentThreadIds = new Set(
    allFindings.map((f) => f.comment?.threadId).filter((id): id is number => id != null)
  )
  const priorComments = postedComments.filter((c) => !currentThreadIds.has(c.threadId))

  // Reflect an in-progress review even after remounting: the local flag is lost
  // on navigation, but the PR's persisted status tells us it's still running.
  const isReviewing = reviewing || pr?.reviewStatus === 'reviewing'
  const fixes =
    followUp &&
    !isReviewing &&
    pr?.status === 'active' &&
    pr.headCommit &&
    lastRun.reviewedCommit === pr.headCommit
      ? verifiedFixes(lastRun, allFindings)
      : []

  async function resolveVerified(selected: Finding[]): Promise<void> {
    if (resolving || !pr || !selected.length) return
    if (
      selected.length > 1 &&
      !window.confirm(
        `Resolve ${selected.length} conversations on ${github ? 'GitHub' : 'Azure DevOps'} PR #${pr.adoPrId}?\n\n${selected.map((f) => `${f.publicId} · ${f.title}`).join('\n')}`
      )
    )
      return
    setResolving(true)
    setError(null)
    try {
      const result = await window.api.resolveVerified(
        prId,
        lastRun.id,
        selected.map((f) => f.id)
      )
      if (!result.ok) setError(result.error)
      // Remote writes are not atomic. Refresh even if a later conversation failed.
      await load()
    } finally {
      setResolving(false)
    }
  }
  useEffect(() => {
    if (
      locating ||
      isReviewing ||
      pr?.status !== 'active' ||
      !pr.headCommit ||
      review?.prId !== prId
    )
      return
    const head = pr.headCommit
    const pending = review.findings.filter(
      (f) => needsFindingLine(f, head) && locationChecks[f.id]?.head !== head
    )
    if (!pending.length) return
    setLocating(true)
    async function locate(): Promise<void> {
      try {
        const result = await window.api.locateFindingLines(prId, head)
        const checks: typeof locationChecks = {}
        for (const { id } of pending)
          checks[id] = { head, error: result.ok ? undefined : result.error }
        if (result.ok) {
          const locations = new Map(result.data.map((item) => [item.id, item]))
          for (const { id, error } of result.data) checks[id] = { head, error }
          setReview((current) => {
            if (current?.prId !== prId) return current
            return {
              ...current,
              findings: current.findings.map((f) => {
                const line = locations.get(f.id)?.line
                return line && needsFindingLine(f, head) ? { ...f, line, anchorCommit: head } : f
              })
            }
          })
        }
        setLocationChecks((current) => ({ ...current, ...checks }))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        setLocationChecks((current) => ({
          ...current,
          ...Object.fromEntries(pending.map((f) => [f.id, { head, error: message }]))
        }))
      } finally {
        setLocating(false)
      }
    }
    void locate()
  }, [isReviewing, locating, locationChecks, pr, prId, review])
  async function updateQueue(ids: number[], queued: boolean): Promise<void> {
    setSavingQueue(true)
    setError(null)
    try {
      const result = await window.api.setReviewQueued(prId, ids, queued)
      if (!result.ok) {
        setError(result.error)
        return
      }
      setReview((current) =>
        current?.prId === prId
          ? {
              ...current,
              findings: current.findings.map((f) =>
                ids.includes(f.id) ? { ...f, reviewQueued: queued } : f
              )
            }
          : current
      )
    } finally {
      setSavingQueue(false)
    }
  }
  const drafts =
    github && pr?.status === 'active' && review?.prId === pr.id
      ? review.findings.filter((f) => f.anchorCommit === pr.headCommit).flatMap(inlineReviewDraft)
      : []
  const queued = allFindings.filter((f) => f.reviewQueued)

  return (
    <div className="review">
      <div className="review-header">
        <button className="btn" onClick={onBack}>
          ← Back
        </button>
        <button
          className="btn"
          onClick={() => void refreshPr()}
          disabled={refreshingPr}
          title={
            github
              ? 'Reload this PR from GitHub'
              : 'Reload this PR from Azure DevOps (title, description, votes, draft, head commit)'
          }
        >
          {refreshingPr ? (
            <>
              <span className="spinner" /> Refreshing…
            </>
          ) : (
            '↻ Refresh'
          )}
        </button>
        <div className="review-status-control">
          <span className="muted small">Status</span>
          {isReviewing ? (
            <span className="review-badge reviewing">Reviewing…</span>
          ) : (
            <select
              className="status-select"
              value={
                pr &&
                ['not_reviewed', 'in_progress', 'reviewed', 'declined'].includes(pr.reviewStatus)
                  ? pr.reviewStatus
                  : ''
              }
              onChange={(e) => void changeStatus(e.target.value as ReviewStatus)}
            >
              {pr &&
                !['not_reviewed', 'in_progress', 'reviewed', 'declined'].includes(
                  pr.reviewStatus
                ) && (
                  <option value="" disabled>
                    {pr.reviewStatus === 'error'
                      ? 'Error'
                      : pr.reviewStatus === 'review_pending'
                        ? 'Review pending'
                        : '—'}
                  </option>
                )}
              <option value="not_reviewed">Not reviewed</option>
              <option value="in_progress">In progress</option>
              <option value="reviewed">Reviewed</option>
              <option value="declined">Decline to review</option>
            </select>
          )}
        </div>
        <div className="spacer" />
        <ReviewDialog
          open={reviewDialogOpen}
          onOpen={openReviewDialog}
          onClose={() => setReviewDialogOpen(false)}
          models={models}
          defaultModel={defaultModel}
          selectedModels={dialogModels}
          onToggleModel={toggleDialogModel}
          skills={skills}
          selectedSkillId={selectedSkillId}
          onSkillChange={setSelectedSkillId}
          reviewDepth={reviewDepth}
          scope={reviewDialogOpen ? dialogScope : defaultScope}
          previousCommit={previousCommit}
          onScopeChange={setDialogScope}
          onReviewDepthChange={setReviewDepth}
          reviewedModels={new Set(reviewHistory.map((r) => r.model))}
          hasReview={!!review}
          isReviewing={isReviewing}
          onRun={runReviewFromDialog}
          onRunDefault={runDefaultReview}
          onReset={resetReviewDialog}
        />
      </div>

      {stale && (
        <div className="banner warn">
          New commits have been pushed since this review
          {pr?.reviewedCommit
            ? ` (reviewed ${pr.reviewedCommit.slice(0, 8)}, now ${pr.headCommit.slice(0, 8)})`
            : ''}
          . Consider re-reviewing.
        </div>
      )}

      {pr && (
        <div className="pr-summary">
          <h1 className="pr-title">
            <span className="mono pr-number">#{pr.adoPrId}</span> {pr.title}
          </h1>
          <div className="pr-meta muted small">
            {pr.author} · {pr.sourceBranch} → {pr.targetBranch} ·{' '}
            <a href={pr.url} target="_blank" rel="noreferrer">
              Open in {github ? 'GitHub' : 'Azure DevOps'}
            </a>
          </div>

          {github && (
            <div className="ado-panel">
              <div className="ado-panel-row">
                <span className={`ado-status-badge ${pr.status}`}>
                  {pr.status === 'active'
                    ? pr.isDraft
                      ? 'Draft'
                      : 'Open'
                    : pr.status === 'completed'
                      ? 'Merged'
                      : 'Closed'}
                </span>
                {pr.githubReviewers?.decisions.map(({ login, state }) => (
                  <span className="small" key={login}>
                    {login}:{' '}
                    {state === 'APPROVED'
                      ? 'Approved'
                      : state === 'CHANGES_REQUESTED'
                        ? 'Requested changes'
                        : 'Commented'}
                  </span>
                ))}
                {!!pr.githubReviewers?.requested.length && (
                  <span className="muted small">
                    Review requested: {pr.githubReviewers.requested.join(', ')}
                  </span>
                )}
              </div>
              {pr.status !== 'completed' && (
                <div className="ado-panel-row">
                  {pr.status === 'active' && (
                    <button
                      className="btn"
                      disabled={refreshingPr || submittingReview}
                      onClick={() =>
                        void changeGitHubState(
                          pr.isDraft ? 'ready' : 'draft',
                          pr.isDraft ? 'Mark ready for review' : 'Convert to draft'
                        )
                      }
                    >
                      {pr.isDraft ? 'Mark ready for review' : 'Convert to draft'}
                    </button>
                  )}
                  <button
                    className="btn"
                    disabled={refreshingPr || submittingReview}
                    onClick={() =>
                      void changeGitHubState(
                        pr.status === 'closed' ? 'reopen' : 'close',
                        pr.status === 'closed' ? 'Reopen PR' : 'Close PR'
                      )
                    }
                  >
                    {pr.status === 'closed' ? 'Reopen PR' : 'Close PR'}
                  </button>
                </div>
              )}
            </div>
          )}
          {github && pr.status === 'active' && (
            <GitHubReviewForm
              key={`${pr.id}:${pr.headCommit}`}
              pr={pr}
              drafts={drafts}
              queued={queued}
              updateQueue={updateQueue}
              busy={submittingReview || savingQueue || refreshingPr}
              setBusy={setSubmittingReview}
              own={pr.author.toLowerCase() === myIdentity.toLowerCase()}
              onSubmitted={async () => {
                await load()
                await refreshPr()
              }}
            />
          )}
          {adoDetails && (
            <div className="ado-panel">
              <div className="ado-panel-row">
                <span className={`ado-status-badge ${adoDetails.status}`}>
                  {adoDetails.isDraft ? 'Draft' : capitalize(adoDetails.status)}
                </span>
                <span className="muted small">
                  {adoDetails.reviewers.filter((r) => r.vote >= 5).length} approved ·{' '}
                  {adoDetails.commentCount} comment{adoDetails.commentCount === 1 ? '' : 's'}
                </span>
              </div>
              <div className="ado-panel-row">
                <label className="muted small">My vote</label>
                <select
                  className="status-select"
                  value={String(adoDetails.myVote)}
                  onChange={(e) => void castVote(Number(e.target.value))}
                >
                  <option value="10">Approve</option>
                  <option value="5">Approve with suggestions</option>
                  <option value="0">No vote</option>
                  <option value="-5">Wait for author</option>
                  <option value="-10">Reject</option>
                </select>
                {adoDetails.status === 'active' && (
                  <>
                    {adoDetails.isDraft ? (
                      <button className="btn" onClick={() => void changeDraft(false)}>
                        Publish
                      </button>
                    ) : (
                      <button className="btn" onClick={() => void changeDraft(true)}>
                        Mark draft
                      </button>
                    )}
                    <button className="btn" onClick={() => void changeAdoStatus('abandoned')}>
                      Abandon
                    </button>
                  </>
                )}
                {adoDetails.status === 'abandoned' && (
                  <button className="btn" onClick={() => void changeAdoStatus('active')}>
                    Reactivate
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="pr-description-block">
            <div className="pr-description-head">
              <strong>Description</strong>
              <div className="pr-description-head-actions">
                {explaining && explainProgress && (
                  <span className="muted small explain-progress">
                    <span className="spinner" /> {explainProgress}
                  </span>
                )}
                <button
                  className="btn"
                  onClick={explainPr}
                  disabled={explaining}
                  title="Explain this PR from its actual code changes (the description is only used as a hint)"
                >
                  {explaining ? 'Explaining…' : 'Explain this PR'}
                </button>
              </div>
            </div>
            <div className="pr-description">
              {pr.description.trim() ? (
                <div className="markdown">
                  <Markdown>{pr.description}</Markdown>
                </div>
              ) : (
                <span className="muted">No description.</span>
              )}
            </div>
            {explanation && (
              <div className="explanation">
                <strong>In plain language</strong>
                <div className="markdown">
                  <Markdown>{explanation}</Markdown>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="tab-bar">
        <button
          className={tab === 'review' ? 'tab active' : 'tab'}
          onClick={() => setTab('review')}
        >
          Review{total > 0 ? ` (${total})` : ''}
        </button>
        <button className={tab === 'files' ? 'tab active' : 'tab'} onClick={() => setTab('files')}>
          Files
        </button>
        <button
          className={tab === 'comments' ? 'tab active' : 'tab'}
          onClick={() => setTab('comments')}
        >
          Comments
        </button>
        <button className={tab === 'chat' ? 'tab active' : 'tab'} onClick={() => setTab('chat')}>
          Chat
        </button>
      </div>

      {isReviewing && (
        <div className="banner info reviewing-banner">
          <span className="spinner" />
          <span>{progress || 'Working…'}</span>
        </div>
      )}
      {error && <div className="banner err">{error}</div>}

      {/* Files tab stays mounted so it prefetches diffs in the background. */}
      {pr && (
        <div style={{ display: tab === 'files' ? 'block' : 'none' }}>
          <FilesTab
            key={`${prId}:${pr.headCommit}:${filesRevision}`}
            onPickLine={pickLine}
            prId={prId}
            model={defaultModel}
            request={fileRequest}
            onChatAbout={chatAboutChange}
          />
        </div>
      )}

      {tab === 'comments' && (
        <CommentsTab
          github={github}
          prId={prId}
          model={defaultModel}
          onOpenInFiles={openInFiles}
          onReviewChanged={load}
        />
      )}

      {/* Chat tab stays mounted so its conversation survives tab switches. */}
      <div style={{ display: tab === 'chat' ? 'block' : 'none' }}>
        <ChatTab
          prId={prId}
          model={defaultModel}
          localCheckoutConfigured={localCheckoutConfigured}
          pinnedChange={pinnedChange}
          onClearPinnedChange={() => setPinnedChange(null)}
          onFindingCreated={load}
          onOpenFinding={openFindingFromChat}
          onOpenCodeChanged={updateOpenCodeHandoff}
          historyRefreshNonce={chatHistoryRefreshNonce}
        />
      </div>

      {tab === 'review' && priorComments.length > 0 && <PriorComments comments={priorComments} />}

      {tab === 'review' && !review && !isReviewing && (
        <div className="empty">
          <p>
            BotSpector hasn’t snooped through this PR yet. Hit “Review this PR” and let me dig in.
            🕵️
          </p>
        </div>
      )}

      {tab === 'review' && review && (
        <>
          <div className="review-meta">
            <span>
              {total} finding{total === 1 ? '' : 's'}
            </span>
            <span className="muted">Model: {review.model}</span>
            {hasPostedComments && (
              <button className="btn small-btn" onClick={refreshComments}>
                Refresh comment status
              </button>
            )}
          </div>

          {reviewHistory.length > 0 && (
            <ReviewHistory
              history={reviewHistory}
              headCommit={pr?.headCommit ?? ''}
              findings={allFindings}
              onOpenFinding={openFinding}
            />
          )}
          {followUp && (
            <div className="ado-panel">
              <strong>
                Follow-up review ·{' '}
                {followUp.base === lastRun.reviewedCommit
                  ? `Comments only at ${followUp.base.slice(0, 8)}`
                  : `${followUp.base.slice(0, 8)} → ${lastRun.reviewedCommit?.slice(0, 8)}`}
                {lastRun.reviewedCommit !== pr?.headCommit ? ' (previous commit)' : ''}
              </strong>
              <FollowUpChecks
                key={lastRun.id}
                summary={followUp}
                findings={allFindings}
                onOpenFinding={openFinding}
                fixes={fixes}
                resolving={resolving}
                onResolve={resolveVerified}
                onReply={pr?.status === 'active' && !isReviewing ? replyToFinding : undefined}
                onDraft={
                  lastRun.reviewedCommit === pr?.headCommit
                    ? async (threadId) => {
                        const result = await window.api.draftFollowUpReply(
                          prId,
                          lastRun.id,
                          threadId
                        )
                        if (!result.ok) {
                          const updated = await window.api.getPullRequest(prId)
                          if (!updated.ok) setError(updated.error)
                          else if (updated.data) {
                            const { headCommit } = updated.data
                            setPr((current) =>
                              current?.id === prId && current.headCommit === lastRun.reviewedCommit
                                ? { ...current, headCommit }
                                : current
                            )
                          }
                        }
                        return result
                      }
                    : undefined
                }
                onReplied={refreshComments}
              />
              <strong>New findings ({newIds.size})</strong>
              {allFindings
                .filter((f) => newIds.has(f.publicId))
                .map((f) => (
                  <button
                    className="btn subtle small-btn"
                    key={f.id}
                    onClick={() => openFinding(f.id)}
                  >
                    {f.publicId} · {f.title}
                  </button>
                ))}
            </div>
          )}

          <div className="filter-bar">
            <FilterChip
              label="All"
              count={total}
              active={filter === 'all'}
              onClick={() => setFilter('all')}
            />
            <FilterChip
              label="Open"
              count={counts.open}
              active={filter === 'open'}
              onClick={() => setFilter('open')}
            />
            <FilterChip
              label="Resolved"
              count={counts.resolved}
              active={filter === 'resolved'}
              onClick={() => setFilter('resolved')}
            />
            <FilterChip
              label="Dismissed"
              count={counts.dismissed}
              active={filter === 'dismissed'}
              onClick={() => setFilter('dismissed')}
            />
          </div>

          {findingsByBucket.map(({ bucket, items }) =>
            items.length === 0 ? null : (
              <section key={bucket} className={`bucket bucket-${bucket.toLowerCase()}`}>
                <h2>
                  {bucket} <span className="count">{items.length}</span>
                </h2>
                {items.map((f) => (
                  <FindingCard
                    github={github}
                    fixVerified={fixes.some((fix) => fix.id === f.id)}
                    locating={
                      locating &&
                      needsFindingLine(f, pr?.headCommit ?? '') &&
                      locationChecks[f.id]?.head !== pr?.headCommit
                    }
                    locationError={locationChecks[f.id]?.error}
                    onPickLine={({ id, publicId, filePath }) => {
                      if (!filePath) return
                      setFileRequest({
                        path: filePath,
                        line: null,
                        nonce: Date.now(),
                        finding: { id, publicId }
                      })
                      setTab('files')
                    }}
                    queued={!!f.reviewQueued}
                    reviewBusy={submittingReview || savingQueue}
                    onToggleReview={
                      f.reviewQueued || drafts.some(({ finding }) => finding.id === f.id)
                        ? () => void updateQueue([f.id], !f.reviewQueued)
                        : undefined
                    }
                    key={f.id}
                    finding={f}
                    model={defaultModel}
                    onChanged={load}
                    onOpenInFiles={openInFiles}
                    onChatAbout={chatAboutFinding}
                    openCodeHandoff={
                      openCodeHandoffs.find((handoff) => handoff.findingId === f.id) ?? null
                    }
                    onOpenCodeChanged={updateOpenCodeHandoff}
                    focusNonce={findingFocus?.id === f.id ? findingFocus.nonce : undefined}
                    currentHeadCommit={pr?.headCommit ?? ''}
                  />
                ))}
              </section>
            )
          )}

          {total === 0 && (
            <div className="empty">Squeaky clean — BotSpector found nothing to nitpick. ✨</div>
          )}
          {total > 0 && visible.length === 0 && <div className="empty">No {filter} findings.</div>}
        </>
      )}
    </div>
  )
}

function FilterChip({
  label,
  count,
  active,
  onClick
}: {
  label: string
  count: number
  active: boolean
  onClick: () => void
}): JSX.Element {
  return (
    <button className={active ? 'chip active' : 'chip'} onClick={onClick}>
      {label} <span className="chip-count">{count}</span>
    </button>
  )
}

function FollowUpChecks({
  summary,
  findings,
  onOpenFinding,
  fixes = [],
  resolving,
  onReply,
  onDraft,
  onReplied,
  onResolve
}: {
  summary: FollowUpSummary
  findings: Finding[]
  onOpenFinding: (id: number) => void
  fixes?: Finding[]
  resolving?: boolean
  onReply?: (threadId: number, text: string) => Promise<void>
  onDraft?: (threadId: number) => ReturnType<typeof window.api.draftFollowUpReply>
  onReplied?: () => Promise<void>
  onResolve?: (selected: Finding[]) => Promise<void>
}): JSX.Element {
  const [reply, setReply] = useState<{
    publicId: string
    threadId: number
    text: string
    drafting?: boolean
    draftError?: string
  } | null>(null)
  const [posting, setPosting] = useState(false)
  const [replyError, setReplyError] = useState('')
  const [posted, setPosted] = useState<number | null>(null)

  async function startReply(publicId: string, threadId: number): Promise<void> {
    setReplyError('')
    setPosted(null)
    const draft = { publicId, threadId, text: '', drafting: !!onDraft }
    setReply(draft)
    if (!onDraft) return
    try {
      const result = await onDraft(threadId)
      if (!result.ok) throw new Error(result.error)
      // A late response must not replace manual edits or a different conversation.
      setReply((current) =>
        current === draft ? { publicId, threadId, text: result.data } : current
      )
    } catch (error) {
      const draftError = error instanceof Error ? error.message : String(error)
      setReply((current) =>
        current === draft ? { publicId, threadId, text: '', draftError } : current
      )
    }
  }

  async function postReply(): Promise<void> {
    if (!onReply || !reply || !reply.text.trim() || posting || resolving) return
    setPosting(true)
    setReplyError('')
    try {
      await onReply(reply.threadId, reply.text.trim())
      setPosted(reply.threadId)
      setReply(null)
    } catch (error) {
      setReplyError(error instanceof Error ? error.message : String(error))
      return
    } finally {
      setPosting(false)
    }
    await onReplied?.()
  }

  return (
    <div>
      <div className="follow-up-row">
        <span className="muted small">Outstanding comments checked: {summary.checks.length}</span>
        {onResolve && fixes.length > 1 && (
          <button
            className="btn small-btn"
            disabled={resolving || !!reply}
            onClick={() => void onResolve(fixes)}
          >
            Resolve all verified fixes
          </button>
        )}
      </div>
      {summary.checks.map((check) => {
        const fix = fixes.find((f) => f.publicId === check.publicId)
        const finding = findings.find(
          (f) =>
            f.publicId === check.publicId &&
            (check.threadId != null
              ? f.comment?.threadId === check.threadId
              : f.title === check.title)
        )
        const comment = finding?.comment
        const threadId =
          onReply && comment?.status === 'posted' && !threadIsTerminal(comment.threadStatus)
            ? comment.threadId
            : null
        const editing = reply?.publicId === check.publicId
        return (
          <div className={`resolution-result ${check.verdict}`} key={check.publicId}>
            <div className="follow-up-row">
              <button
                type="button"
                className="follow-up-heading"
                disabled={!finding}
                title={finding ? `Open ${check.publicId}` : 'Finding no longer available'}
                onClick={() => finding && onOpenFinding(finding.id)}
              >
                <span className="resolution-verdict">
                  {check.publicId} ·{' '}
                  {check.verdict === 'resolved' ? 'Fix verified' : capitalize(check.verdict)}
                </span>{' '}
                · {check.title}
              </button>
              {onResolve && finding?.status === 'resolved' && (
                <span className="status-pill resolved">Resolved</span>
              )}
              {threadId != null && !editing && (
                <button
                  className="btn subtle small-btn"
                  disabled={resolving || !!reply}
                  title={`Reply to ${check.publicId} on the PR`}
                  onClick={() => void startReply(check.publicId, threadId)}
                >
                  Reply
                </button>
              )}
              {onResolve && fix && (
                <button
                  className="btn small-btn"
                  title={`Resolve ${check.publicId} on the PR`}
                  disabled={resolving || !!reply}
                  onClick={() => void onResolve([fix])}
                >
                  Resolve
                </button>
              )}
            </div>
            <p className="resolution-explanation">{check.explanation}</p>
            {threadId != null && posted === threadId && (
              <span role="status" className="muted small">
                Reply posted
              </span>
            )}
            {editing && reply && (
              <div className="ado-thread-reply">
                <div className="muted small">Replying to: {comment?.draftText}</div>
                <textarea
                  autoFocus
                  className="comment-editor"
                  rows={3}
                  aria-label={`Reply to ${check.publicId}`}
                  placeholder={
                    reply.drafting ? 'Drafting a reply… Type to write your own.' : 'Write a reply…'
                  }
                  value={reply.text}
                  disabled={posting}
                  onChange={(event) =>
                    setReply({
                      publicId: reply.publicId,
                      threadId: reply.threadId,
                      text: event.target.value
                    })
                  }
                />
                {threadId !== reply.threadId && (
                  <div role="alert" className="banner err">
                    This conversation is no longer available for replies.
                  </div>
                )}
                {!onDraft && !reply.text && (
                  <div className="muted small" role="status">
                    The PR has new commits. Run Follow-up review to draft a reply, or write your
                    own.
                  </div>
                )}
                {(replyError || (onDraft && reply.draftError)) && (
                  <div role="alert" className="banner err">
                    {replyError || reply.draftError}
                  </div>
                )}
                <div className="ado-thread-actions">
                  {!reply.text && !reply.drafting && onDraft && threadId != null && (
                    <button
                      className="btn subtle small-btn"
                      onClick={() => void startReply(check.publicId, threadId)}
                    >
                      Draft reply
                    </button>
                  )}
                  <span className="spacer" />
                  <button
                    className="btn subtle small-btn"
                    disabled={posting}
                    onClick={() => setReply(null)}
                  >
                    Cancel
                  </button>
                  <button
                    className="btn primary small-btn"
                    disabled={posting || threadId !== reply.threadId || !reply.text.trim()}
                    onClick={() => void postReply()}
                  >
                    {posting ? 'Posting…' : 'Post reply'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// Immutable review-pass history, including the model, findings attribution, and
// the exact skill configuration and options used at the time.
function ReviewHistory({
  history,
  findings,
  onOpenFinding,
  headCommit
}: {
  history: ReviewSummary[]
  findings: Finding[]
  onOpenFinding: (id: number) => void
  headCommit: string
}): JSX.Element {
  return (
    <details className="review-history">
      <summary>
        Review history <span className="count">{history.length}</span>
      </summary>
      <div className="review-history-body">
        {history.map((r) => {
          const commit = r.reviewedCommit ?? ''
          const onOldCommit = !!commit && !!headCommit && commit !== headCommit
          const settings = r.settings
          const reviewSkills = settings?.skills ?? []
          return (
            <div key={r.id} className="review-history-row">
              <div className="review-history-head">
                <span className="rh-model mono">{r.model}</span>
                <span className="muted small">{new Date(r.createdAt).toLocaleString()}</span>
                {commit ? (
                  <span
                    className={`rh-commit mono small ${onOldCommit ? 'stale' : ''}`}
                    title={
                      onOldCommit
                        ? `Reviewed on ${commit} — the PR has since moved to ${headCommit}`
                        : `Reviewed on ${commit} (current head)`
                    }
                  >
                    @{commit.slice(0, 8)}
                    {onOldCommit ? ' · previous commit' : ''}
                  </span>
                ) : (
                  <span className="muted small">commit n/a</span>
                )}
              </div>
              {settings ? (
                <div className="review-history-config small">
                  {settings.followUp && (
                    <details>
                      <summary>Follow-up since {settings.followUp.base.slice(0, 8)}</summary>
                      <FollowUpChecks
                        summary={settings.followUp}
                        findings={findings}
                        onOpenFinding={onOpenFinding}
                      />
                    </details>
                  )}
                  <span className="rh-setting">
                    <span className="rh-setting-label">Depth</span>
                    {capitalize(settings.depth)}
                  </span>
                  <span className="rh-setting">
                    <span className="rh-setting-label">
                      {reviewSkills.length === 1 ? 'Skill' : 'Skills'}
                    </span>
                    {reviewSkills.length > 0
                      ? reviewSkills.map((skill) => skill.name).join(', ')
                      : 'None'}
                  </span>
                  {settings.models.length > 1 && (
                    <span className="rh-setting">
                      <span className="rh-setting-label">Panel</span>
                      {settings.models.length} models
                    </span>
                  )}
                  <details className="rh-settings-detail">
                    <summary>Settings used</summary>
                    <div className="rh-settings-body">
                      <div className="rh-settings-line">
                        <span className="rh-setting-label">Models</span>
                        <span className="mono">{settings.models.join(', ')}</span>
                      </div>
                      <div className="rh-settings-line">
                        <span className="rh-setting-label">Review depth</span>
                        <span>{capitalize(settings.depth)}</span>
                      </div>
                      {reviewSkills.map((skill) => (
                        <div key={skill.id} className="rh-skill-detail">
                          <div className="rh-skill-head">
                            <strong>{skill.name}</strong>
                            <span className="muted">
                              {skill.source === 'builtin' ? 'Built-in' : 'Imported'}
                              {skill.version ? ` · v${skill.version}` : ''}
                              {skill.instructionsOverridden ? ' · customized' : ''}
                            </span>
                          </div>
                          <div className="muted">{skill.description}</div>
                          {skill.filePatterns.length > 0 && (
                            <div className="rh-settings-line">
                              <span className="rh-setting-label">File patterns</span>
                              <span className="mono">{skill.filePatterns.join(', ')}</span>
                            </div>
                          )}
                          {skill.toolAllowlist.length > 0 && (
                            <div className="rh-settings-line">
                              <span className="rh-setting-label">Allowed tools</span>
                              <span className="mono">{skill.toolAllowlist.join(', ')}</span>
                            </div>
                          )}
                          <details className="rh-skill-instructions">
                            <summary>Instructions used</summary>
                            <pre>{skill.instructions}</pre>
                          </details>
                        </div>
                      ))}
                    </div>
                  </details>
                </div>
              ) : (
                <div className="muted small review-history-config">
                  Settings were not recorded for this legacy review.
                </div>
              )}
              <div className="review-history-findings small">
                <span className="rh-label">Raised:</span>
                {r.createdFindings.length > 0 ? (
                  r.createdFindings.map((id) => (
                    <span key={id} className="rh-chip created mono">
                      {id}
                    </span>
                  ))
                ) : (
                  <span className="muted">none</span>
                )}
                <span className="rh-label">+1&apos;d:</span>
                {r.contributedFindings.length > 0 ? (
                  r.contributedFindings.map((id) => (
                    <span key={id} className="rh-chip plusone mono">
                      {id}
                    </span>
                  ))
                ) : (
                  <span className="muted">none</span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </details>
  )
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s
}

// The unified "Review this PR" control: a primary button that opens a dialog
// to choose a skill and one or more models. Selecting a single model runs a
// normal review; selecting several runs a panel review where each model's
// findings stack — overlaps become "+1" contributions, unique issues get added.
function ReviewDialog({
  scope,
  previousCommit,
  onScopeChange,
  open,
  onOpen,
  onClose,
  models,
  defaultModel,
  selectedModels,
  onToggleModel,
  skills,
  selectedSkillId,
  onSkillChange,
  reviewDepth,
  onReviewDepthChange,
  reviewedModels,
  hasReview,
  isReviewing,
  onRun,
  onRunDefault,
  onReset
}: {
  scope: ReviewScope
  previousCommit?: string | null
  onScopeChange: (scope: ReviewScope) => void
  open: boolean
  onOpen: () => void
  onClose: () => void
  models: CopilotModel[]
  defaultModel: string
  selectedModels: Set<string>
  onToggleModel: (id: string) => void
  skills: Skill[]
  selectedSkillId: string
  onSkillChange: (id: string) => void
  reviewDepth: ReviewDepth
  onReviewDepthChange: (depth: ReviewDepth) => void
  reviewedModels: Set<string>
  hasReview: boolean
  isReviewing: boolean
  onRun: () => Promise<void> | void
  onRunDefault: () => Promise<void> | void
  onReset: () => void
}): JSX.Element {
  const count = selectedModels.size
  const activeSkill = skills.find((s) => s.id === selectedSkillId)
  const noModels = models.length === 0
  return (
    <div className="panel-review-control">
      {/* Split button: the main action runs a review with the default model;
          the arrow opens the dialog to change the skill or models. */}
      <div className="split-button">
        <button
          className="btn primary split-main"
          onClick={() => void onRunDefault()}
          disabled={isReviewing || noModels}
          title={`Run a ${reviewDepth} ${scope === 'follow-up' ? 'follow-up' : 'full'} review with the default model. Use the arrow to change review options.`}
        >
          {isReviewing ? (
            <>
              <span className="spinner" /> Reviewing…
            </>
          ) : scope === 'follow-up' ? (
            'Follow-up review'
          ) : hasReview ? (
            `${capitalize(reviewDepth)} re-review`
          ) : (
            `${capitalize(reviewDepth)} review`
          )}
        </button>
        <button
          className="btn primary split-arrow"
          onClick={onOpen}
          disabled={isReviewing || noModels}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label="Change review options"
          title="Choose review depth, skill, and one or more models"
        >
          <span aria-hidden="true">▾</span>
        </button>
      </div>
      {open && (
        <>
          <div className="panel-review-scrim" onClick={onClose} />
          <div className="panel-review-menu" onClick={(e) => e.stopPropagation()}>
            <div className="panel-review-head">
              <strong>Review this PR</strong>
              {!previousCommit && (
                <p className="muted small">
                  Pick a review depth, skill, and one or more models. Several models run as a panel.
                </p>
              )}
            </div>

            {previousCommit && (
              <div className="review-dialog-field">
                <span className="muted small">Review scope</span>
                <div className="review-depth-options" role="radiogroup" aria-label="Review scope">
                  {(['full', 'follow-up'] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={scope === value}
                      className={`review-depth-option${scope === value ? ' active' : ''}`}
                      onClick={() => onScopeChange(value)}
                    >
                      {value === 'full' ? 'Full review' : 'Follow-up review'}
                    </button>
                  ))}
                </div>
                <span className="muted small">
                  {scope === 'full'
                    ? 'Review the entire PR.'
                    : `Check outstanding posted comments and review changes since ${previousCommit.slice(0, 8)}.`}
                </span>
              </div>
            )}
            <div className="review-dialog-field">
              <span className="muted small">Review depth</span>
              <div className="review-depth-options" role="radiogroup" aria-label="Review depth">
                <button
                  type="button"
                  className={`review-depth-option${reviewDepth === 'quick' ? ' active' : ''}`}
                  role="radio"
                  aria-checked={reviewDepth === 'quick'}
                  title="Faster pass focused on high-risk changes and clear issues"
                  onClick={() => onReviewDepthChange('quick')}
                >
                  Quick
                </button>
                <button
                  type="button"
                  className={`review-depth-option${reviewDepth === 'intensive' ? ' active' : ''}`}
                  role="radio"
                  aria-checked={reviewDepth === 'intensive'}
                  title="Deeper pass with high reasoning effort and a larger inspection budget"
                  onClick={() => onReviewDepthChange('intensive')}
                >
                  Intensive
                </button>
              </div>
            </div>

            <label className="review-dialog-field">
              <span className="muted small">Skill</span>
              <select
                className="status-select"
                value={selectedSkillId}
                onChange={(e) => onSkillChange(e.target.value)}
                disabled={skills.length === 0}
              >
                {skills.length === 0 && <option value={selectedSkillId}>{selectedSkillId}</option>}
                {skills.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              {activeSkill && <span className="muted small">{activeSkill.description}</span>}
            </label>

            <div className="review-dialog-field">
              <span className="muted small">Models</span>
              <div className="panel-review-list">
                {models.length === 0 && (
                  <div className="muted small">No models available. Check Copilot in Settings.</div>
                )}
                {models.map((m) => {
                  const already = reviewedModels.has(m.id)
                  const checked = selectedModels.has(m.id)
                  return (
                    <label key={m.id} className="panel-review-item">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => onToggleModel(m.id)}
                      />
                      <span className="panel-review-item-name">
                        {m.name}
                        {m.id === defaultModel ? ' (default)' : ''}
                      </span>
                      {already && (
                        <span
                          className="panel-review-tag"
                          title="This model has already reviewed this PR — running it again will re-check its own findings and re-consider new issues."
                        >
                          already reviewed
                        </span>
                      )}
                    </label>
                  )
                })}
              </div>
            </div>

            <div className="panel-review-actions">
              <button className="btn subtle small-btn" onClick={onReset}>
                Reset to default
              </button>
              <div className="spacer" />
              <button className="btn subtle small-btn" onClick={onClose}>
                Cancel
              </button>
              <button
                className="btn primary small-btn"
                onClick={() => void onRun()}
                disabled={count === 0}
              >
                {count > 1 ? `Run panel (${count})` : 'Run review'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}

// Map Azure DevOps comment-thread status values to friendly labels/styles.
function threadStateLabel(status: string | null): string {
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

function threadStateClass(status: string | null): string {
  switch ((status ?? '').toLowerCase()) {
    case 'active':
    case 'pending':
      return 'open'
    case 'fixed':
    case 'closed':
    case 'bydesign':
      return 'resolved'
    case 'wontfix':
      return 'wontfix'
    default:
      return 'unknown'
  }
}

function inlineReviewDraft(f: Finding) {
  if (
    f.status !== 'open' ||
    f.comment?.status !== 'draft' ||
    !f.filePath ||
    !f.line ||
    !f.comment.draftText.trim()
  )
    return []
  const draft = {
    findingId: f.id,
    path: f.filePath.replace(/^\/+/, ''),
    line: f.line,
    body: f.comment.draftText.trim()
  }
  return [{ finding: f, draft }]
}

function GitHubReviewForm({
  pr,
  drafts,
  queued,
  updateQueue,
  busy,
  setBusy,
  own,
  onSubmitted
}: {
  pr: PullRequest
  drafts: { finding: Finding; draft: GitHubReviewDraft }[]
  queued: Finding[]
  updateQueue: (ids: number[], queued: boolean) => Promise<void>
  busy: boolean
  setBusy: (busy: boolean) => void
  own: boolean
  onSubmitted: () => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [event, setEvent] = useState<GitHubReviewEvent>('COMMENT')
  const [editedBody, setEditedBody] = useState<string | null>(null)
  const [pending, setPending] = useState<PendingGitHubReview | null>(null)
  const [includePending, setIncludePending] = useState(false)
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState(false)
  async function checkPending(): Promise<void> {
    setChecking(true)
    setChecked(false)
    setIncludePending(false)
    setError('')
    const result = await window.api.pendingGitHubReview(pr.id)
    setChecking(false)
    if (!result.ok) {
      setError(result.error)
      return
    }
    setPending(result.data)
    setChecked(true)
  }
  const [error, setError] = useState('')
  const [url, setUrl] = useState('')
  const [warning, setWarning] = useState<string | null>(null)
  const selected = drafts.filter((d) => d.finding.reviewQueued).map((d) => d.draft)
  const unavailable = queued.filter((f) => !selected.some((d) => d.findingId === f.id))
  const additions = pending ? unstagedDrafts(selected, pending).length : selected.length
  const total = additions + (pending?.comments.length ?? 0)
  const count = `${total} ${pending ? '' : 'inline '}comment${total === 1 ? '' : 's'}`
  const body =
    editedBody ?? (total && !pending?.body ? `I've left ${count} for you to review.` : '')
  const summary = [pending?.body, body.trim()].filter(Boolean).join('\n\n')
  const older = pending && pending.commit !== pr.headCommit
  const actions: Record<GitHubReviewEvent, string> = {
    COMMENT: 'Comment',
    APPROVE: 'Approve',
    REQUEST_CHANGES: 'Request changes'
  }
  const commentOnly = own || pr.isDraft
  async function submit(): Promise<void> {
    if (
      !window.confirm(
        `${actions[event]} on ${pr.url} at ${pr.headCommit.slice(0, 8)} with ${count}?${pending ? `\nThis publishes your pending GitHub review (${pending.comments.length} existing, ${additions} new).` : ''}\n\n${summary}`
      )
    )
      return
    setBusy(true)
    setError('')
    const result = await window.api.submitGitHubReview(
      pr.id,
      pr.headCommit,
      event,
      summary,
      selected,
      pending
    )
    setBusy(false)
    if (!result.ok) {
      setChecked(false)
      setIncludePending(false)
      setError(result.error)
      return
    }
    setUrl(result.data.url)
    setWarning(result.data.warning)
    setPending(null)
    setOpen(false)
    setEditedBody(null)
    setEvent('COMMENT')
    onSubmitted()
  }
  return (
    <div className="ado-panel">
      <div className="ado-panel-row">
        <button
          className="btn"
          disabled={busy || checking}
          onClick={() => {
            if (!open) void checkPending()
            setOpen(!open)
          }}
        >
          {open
            ? 'Hide review'
            : queued.length
              ? 'Continue GitHub review…'
              : 'Submit GitHub review…'}
        </button>
        {queued.length > 0 && <span className="muted small">{queued.length} queued locally</span>}
        {url && (
          <a href={url} target="_blank" rel="noreferrer">
            View submitted review
          </a>
        )}
      </div>
      {warning && <div className="banner warn">{warning}</div>}
      {open && (
        <>
          <div className="ado-panel-row">
            {checking ? (
              <span role="status">Checking GitHub for a pending review…</span>
            ) : (
              <button className="btn small-btn" disabled={busy} onClick={() => void checkPending()}>
                Reload review
              </button>
            )}
            <a href={`${pr.url}/files`} target="_blank" rel="noreferrer">
              Review on GitHub
            </a>
          </div>
          {pending && checked && (
            <div className="ado-panel">
              <strong>
                Your pending GitHub review ({pending.comments.length}{' '}
                {pending.comments.length === 1 ? 'comment' : 'comments'})
              </strong>
              {older && (
                <span className="muted small">
                  Started on an earlier commit. Check these comments before publishing. Approval
                  requires a fresh review.
                </span>
              )}
              {pending.body && <div className="reply-text">{pending.body}</div>}
              <div className="github-review-drafts">
                {pending.comments.map((c) => (
                  <div key={c.id} className="prior-comment">
                    <span className="mono small">
                      {c.path}
                      {c.line ? `:${c.line}` : ''}
                      {c.outdated ? ' (outdated)' : ''}
                      {c.reply ? ' (reply)' : ''}
                    </span>
                    <span className="reply-text">{c.body}</span>
                  </div>
                ))}
              </div>
              {additions < selected.length && (
                <span>Matching comments already in this review won’t be added twice.</span>
              )}
              <label>
                <input
                  type="checkbox"
                  checked={includePending}
                  disabled={busy}
                  onChange={(e) => setIncludePending(e.target.checked)}
                />
                Submit this pending review with {additions} new{' '}
                {additions === 1 ? 'comment' : 'comments'}
              </label>
              <span className="muted small">
                GitHub allows one pending review. To keep it separate, finish it on GitHub, then
                reload here.
              </span>
            </div>
          )}
          <span className="muted small">
            Select saved inline drafts to include. Unchecked drafts stay local. Post file-only
            comments individually.
          </span>
          {drafts.length > 1 && selected.length < drafts.length && (
            <div className="ado-panel-row">
              <button
                className="btn small-btn"
                disabled={busy}
                onClick={() =>
                  void updateQueue(
                    drafts.map((d) => d.finding.id),
                    true
                  )
                }
              >
                Queue all ({drafts.length})
              </button>
            </div>
          )}
          {drafts.length > 0 && (
            <div className="github-review-drafts">
              {drafts.map(({ finding, draft }) => (
                <label key={finding.id}>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={!!finding.reviewQueued}
                    onChange={(e) => void updateQueue([finding.id], e.target.checked)}
                  />
                  <span>
                    <strong>
                      {finding.bucket} · {finding.title}
                    </strong>
                    <span className="mono muted small">
                      {draft.path}:{draft.line}
                    </span>
                    <span className="reply-text">{draft.body}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
          {unavailable.map((f) => (
            <div className="banner warn" key={f.id}>
              {f.publicId} is queued but needs a valid draft and line in the latest diff.{' '}
              <button
                className="btn"
                disabled={busy}
                onClick={() => void updateQueue([f.id], false)}
              >
                Remove from review
              </button>
            </div>
          ))}
          <div className="ado-panel-row">
            <select
              aria-label="GitHub review action"
              className="status-select"
              disabled={busy}
              value={event}
              onChange={(e) => setEvent(e.target.value as GitHubReviewEvent)}
            >
              <option value="COMMENT">Comment</option>
              <option value="APPROVE" disabled={commentOnly || !!older}>
                Approve
              </option>
              <option value="REQUEST_CHANGES" disabled={commentOnly}>
                Request changes
              </option>
            </select>
            {commentOnly && (
              <span className="muted small">
                Only comments are available on your own PRs and drafts.
              </span>
            )}
          </div>
          <textarea
            className="comment-editor"
            aria-label="GitHub review summary"
            rows={3}
            value={body}
            disabled={busy}
            placeholder={
              pending?.body
                ? 'Add to the pending summary (optional)'
                : event === 'APPROVE'
                  ? 'Optional review summary'
                  : 'Review summary'
            }
            onChange={(e) => setEditedBody(e.target.value)}
          />
          {error && <div className="banner err">{error}</div>}
          <div className="ado-panel-row">
            <button
              className="btn primary"
              disabled={
                busy ||
                !checked ||
                (!!pending && !includePending) ||
                (!!older && event === 'APPROVE') ||
                unavailable.length > 0 ||
                pr.reviewStatus === 'reviewing' ||
                (event !== 'APPROVE' && !summary.trim()) ||
                (commentOnly && event !== 'COMMENT')
              }
              onClick={() => void submit()}
            >
              {busy ? 'Submitting…' : `${actions[event]} on GitHub${total ? ` (${count})` : ''}`}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

function PriorComments({ comments }: { comments: PostedComment[] }): JSX.Element {
  return (
    <section className="prior-comments">
      <h2>
        Comments from previous reviews <span className="count">{comments.length}</span>
      </h2>
      <p className="muted small">
        These were posted in an earlier review. Their status and discussion below are kept in sync
        with the pull request.
      </p>
      {comments.map((c) => (
        <div key={c.id} className="prior-comment">
          <div className="prior-comment-head">
            {c.findingPublicId && <span className="mono">{c.findingPublicId}</span>}
            {c.bucket && (
              <span className={`review-badge bucket-tag-${c.bucket.toLowerCase()}`}>
                {c.bucket}
              </span>
            )}
            {c.findingTitle && <span className="prior-comment-title">{c.findingTitle}</span>}
            <span className={`thread-pill ${threadStateClass(c.threadStatus)}`}>
              {threadStateLabel(c.threadStatus)}
            </span>
          </div>
          <div className="prior-comment-body">{c.commentText}</div>
          {c.replies.length > 0 && (
            <div className="replies">
              {c.replies.map((r, i) => (
                <div key={i} className="reply">
                  <div className="reply-head small">
                    <span className="reply-author">{r.author}</span>
                    {r.date && (
                      <span className="muted"> · {new Date(r.date).toLocaleString()}</span>
                    )}
                  </div>
                  <div className="reply-text">{r.text}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </section>
  )
}

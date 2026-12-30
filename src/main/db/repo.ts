import { randomUUID } from 'crypto'
import { AsyncLocalStorage } from 'async_hooks'
import { getDb } from './db'
import { z } from 'zod'
import { threadIsTerminal } from '../../shared/types'
import type {
  ChatMessage,
  Comment,
  Finding,
  GitHubReviewDraft,
  FindingBucket,
  FindingStatus,
  OpenCodeChangedFile,
  OpenCodeHandoff,
  PostedComment,
  PullRequest,
  ResolutionAssessment,
  RepositoryProfile,
  RepositoryProfileInput,
  Review,
  ReviewRunSettings,
  ReviewSkillSnapshot,
  ReviewStatus,
  ReviewSummary
} from '../../shared/types'

// ---- settings ----

const DEFAULT_SETTINGS: Record<string, string> = {
  adoOrg: '',
  adoProject: '',
  adoRepo: '',
  activeRepositoryProfileId: '',
  model: '',
  openCodeExecutablePath: ''
}

const repositoryProfileContext = new AsyncLocalStorage<RepositoryProfile>()

export function getSetting(key: string): string {
  const profile = repositoryProfileContext.getStore()
  if (profile) {
    if (key === 'adoOrg') return profile.adoOrg
    if (key === 'adoProject') return profile.adoProject
    if (key === 'adoRepo') return profile.adoRepo
    if (key === 'myIdentity') return profile.myIdentity
  }
  const db = getDb()
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    { value: string } | undefined
  return row?.value ?? DEFAULT_SETTINGS[key] ?? ''
}

export function setSetting(key: string, value: string): void {
  const db = getDb()
  db.prepare(
    `INSERT INTO settings(key, value) VALUES(?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value)
}

interface RepositoryProfileRow {
  provider: RepositoryProfile['provider']
  id: string
  nickname: string
  ado_org: string
  ado_project: string
  ado_repo: string
  my_identity: string
  local_checkout_path: string
}

function mapRepositoryProfile(row: RepositoryProfileRow): RepositoryProfile {
  return {
    provider: row.provider,
    id: row.id,
    nickname: row.nickname,
    adoOrg: row.ado_org,
    adoProject: row.ado_project,
    adoRepo: row.ado_repo,
    myIdentity: row.my_identity,
    localCheckoutPath: row.local_checkout_path
  }
}

function normalizeRepositoryProfile(input: RepositoryProfileInput): RepositoryProfileInput {
  const provider = input.provider ?? 'azure'
  const normalized = {
    provider,
    nickname: input.nickname.trim(),
    adoOrg: input.adoOrg.trim(),
    // GitHub profiles use owner/repo without an Azure project.
    adoProject: provider === 'github' ? '' : input.adoProject.trim(),
    adoRepo: input.adoRepo.trim(),
    myIdentity: input.myIdentity.trim(),
    localCheckoutPath: input.localCheckoutPath?.trim() ?? ''
  }
  if (!normalized.nickname) throw new Error('Repository nickname is required.')
  if (provider === 'github') {
    if (!normalized.adoOrg || !normalized.adoRepo) throw new Error('Select a GitHub repository.')
    return normalized
  }
  if (!normalized.adoOrg) throw new Error('Azure DevOps organization is required.')
  if (!normalized.adoProject) throw new Error('Azure DevOps project is required.')
  if (!normalized.adoRepo) throw new Error('Azure DevOps repository is required.')
  return normalized
}

function profileFromDb(profileId: string, includeArchived = false): RepositoryProfile | null {
  const archivedClause = includeArchived ? '' : 'AND archived_at IS NULL'
  const row = getDb()
    .prepare(
      `SELECT id, nickname, provider, ado_org, ado_project, ado_repo, my_identity, local_checkout_path
       FROM repository_profiles
       WHERE id = ? ${archivedClause}`
    )
    .get(profileId) as RepositoryProfileRow | undefined
  return row ? mapRepositoryProfile(row) : null
}

function projectActiveProfile(profile: RepositoryProfile | null): void {
  const values: Array<[string, string]> = [
    ['activeRepositoryProfileId', profile?.id ?? ''],
    ['adoOrg', profile?.adoOrg ?? ''],
    ['adoProject', profile?.adoProject ?? ''],
    ['adoRepo', profile?.adoRepo ?? ''],
    ['myIdentity', profile?.myIdentity ?? '']
  ]
  const statement = getDb().prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  )
  for (const value of values) statement.run(...value)
}

export function listRepositoryProfiles(): RepositoryProfile[] {
  const rows = getDb()
    .prepare(
      `SELECT id, nickname, provider, ado_org, ado_project, ado_repo, my_identity, local_checkout_path
       FROM repository_profiles
       WHERE archived_at IS NULL
       ORDER BY nickname COLLATE NOCASE, id`
    )
    .all() as RepositoryProfileRow[]
  return rows.map(mapRepositoryProfile)
}

export function getActiveRepositoryProfile(): RepositoryProfile | null {
  const profileId = getSetting('activeRepositoryProfileId')
  return profileId ? profileFromDb(profileId) : null
}

export function getCurrentRepositoryProfile(): RepositoryProfile | null {
  return repositoryProfileContext.getStore() ?? getActiveRepositoryProfile()
}

export function getCurrentRepositoryProfileId(): string | null {
  return getCurrentRepositoryProfile()?.id ?? null
}

export function withRepositoryProfile<T>(
  profileId: string,
  operation: () => Promise<T>
): Promise<T> {
  const profile = profileFromDb(profileId, true)
  if (!profile) throw new Error('Repository profile not found.')
  return repositoryProfileContext.run(profile, operation)
}

export function withPullRequestProfile<T>(prId: number, operation: () => Promise<T>): Promise<T> {
  const row = getDb().prepare('SELECT repo FROM pull_requests WHERE id = ?').get(prId) as
    { repo: string } | undefined
  return row ? withRepositoryProfile(row.repo, operation) : operation()
}

export function withFindingProfile<T>(findingId: number, operation: () => Promise<T>): Promise<T> {
  const row = getDb()
    .prepare(
      `SELECT p.repo
       FROM findings f
       JOIN reviews r ON r.id = f.review_id
       JOIN pull_requests p ON p.id = r.pr_id
       WHERE f.id = ?`
    )
    .get(findingId) as { repo: string } | undefined
  return row ? withRepositoryProfile(row.repo, operation) : operation()
}

export function saveRepositoryProfile(
  profileId: string | null,
  input: RepositoryProfileInput,
  saveToken?: (profileId: string) => void
): RepositoryProfile {
  const normalized = normalizeRepositoryProfile(input)
  const db = getDb()

  return db.transaction(() => {
    const current = profileId ? profileFromDb(profileId) : null
    if (profileId && !current) throw new Error('Repository profile not found.')
    if (current && current.provider !== normalized.provider) {
      throw new Error('Add a new profile to change repository provider.')
    }

    const sourceOwner = db
      .prepare(
        `SELECT id, archived_at
         FROM repository_profiles
         WHERE provider = ? AND ado_org = ? AND ado_project = ? AND ado_repo = ?`
      )
      .get(normalized.provider, normalized.adoOrg, normalized.adoProject, normalized.adoRepo) as
      { id: string; archived_at: string | null } | undefined
    if (sourceOwner && sourceOwner.id !== profileId && sourceOwner.archived_at === null) {
      if (normalized.provider === 'github')
        throw new Error('That GitHub repository already has a profile.')
      throw new Error('That Azure DevOps repository already has a profile.')
    }

    const targetId = current?.id ?? sourceOwner?.id ?? randomUUID()
    const nicknameOwner = db
      .prepare(
        `SELECT id FROM repository_profiles
         WHERE nickname = ? AND archived_at IS NULL AND id != ?`
      )
      .get(normalized.nickname, targetId) as { id: string } | undefined
    if (nicknameOwner) {
      throw new Error(`A repository profile named "${normalized.nickname}" already exists.`)
    }

    if (current) {
      const sourceChanged =
        current.adoOrg.toLocaleLowerCase() !== normalized.adoOrg.toLocaleLowerCase() ||
        current.adoProject.toLocaleLowerCase() !== normalized.adoProject.toLocaleLowerCase() ||
        current.adoRepo.toLocaleLowerCase() !== normalized.adoRepo.toLocaleLowerCase()
      if (
        sourceChanged &&
        db.prepare('SELECT 1 FROM pull_requests WHERE repo = ? LIMIT 1').get(current.id)
      ) {
        throw new Error(
          'Repository details cannot be changed after pull requests have been stored. Add a new profile instead.'
        )
      }
      db.prepare(
        `UPDATE repository_profiles
         SET nickname = ?, ado_org = ?, ado_project = ?, ado_repo = ?, my_identity = ?,
             local_checkout_path = ?
         WHERE id = ?`
      ).run(
        normalized.nickname,
        normalized.adoOrg,
        normalized.adoProject,
        normalized.adoRepo,
        normalized.myIdentity,
        normalized.localCheckoutPath,
        current.id
      )
    } else if (sourceOwner) {
      db.prepare(
        `UPDATE repository_profiles
         SET nickname = ?, ado_org = ?, ado_project = ?, ado_repo = ?, my_identity = ?,
             local_checkout_path = ?, archived_at = NULL
         WHERE id = ?`
      ).run(
        normalized.nickname,
        normalized.adoOrg,
        normalized.adoProject,
        normalized.adoRepo,
        normalized.myIdentity,
        normalized.localCheckoutPath,
        sourceOwner.id
      )
    } else {
      db.prepare(
        `INSERT INTO repository_profiles
           (id, nickname, ado_org, ado_project, ado_repo, my_identity, local_checkout_path, provider)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        targetId,
        normalized.nickname,
        normalized.adoOrg,
        normalized.adoProject,
        normalized.adoRepo,
        normalized.myIdentity,
        normalized.localCheckoutPath,
        normalized.provider
      )
    }

    const saved = profileFromDb(targetId)
    if (!saved) throw new Error('Could not save repository profile.')
    if (!getActiveRepositoryProfile() || getSetting('activeRepositoryProfileId') === saved.id) {
      projectActiveProfile(saved)
    }
    // Use the final ID (including restored profiles) before committing the SQLite changes.
    saveToken?.(saved.id)
    return saved
  })()
}

export function selectRepositoryProfile(profileId: string): RepositoryProfile {
  const db = getDb()
  return db.transaction(() => {
    const profile = profileFromDb(profileId)
    if (!profile) throw new Error('Repository profile not found.')
    projectActiveProfile(profile)
    return profile
  })()
}

export function deleteRepositoryProfile(profileId: string): void {
  const db = getDb()
  db.transaction(() => {
    const profile = profileFromDb(profileId)
    if (!profile) throw new Error('Repository profile not found.')
    db.prepare("UPDATE repository_profiles SET archived_at = datetime('now') WHERE id = ?").run(
      profileId
    )
    if (getSetting('activeRepositoryProfileId') !== profileId) return
    const fallback = listRepositoryProfiles()[0] ?? null
    projectActiveProfile(fallback)
  })()
}

// ---- pull requests ----

interface PrRow {
  id: number
  ado_pr_id: number
  repo: string
  title: string
  description: string
  author: string
  status: string
  url: string
  source_branch: string
  target_branch: string
  head_commit: string
  reviewed_commit: string | null
  review_status: string
  posted_comments: number | null
  unaddressed_comments: number | null
  comment_replies: number | null
  is_draft: number | null
  approvals: number | null
  reviewer_count: number | null
  comment_count: number | null
  unresolved_comment_count: number | null
  my_vote: number | null
  updated_at: string
}

function mapPr(row: PrRow): PullRequest {
  return {
    id: row.id,
    adoPrId: row.ado_pr_id,
    repo: row.repo,
    title: row.title,
    description: row.description ?? '',
    author: row.author,
    status: row.status,
    url: row.url,
    sourceBranch: row.source_branch,
    targetBranch: row.target_branch,
    headCommit: row.head_commit ?? '',
    reviewedCommit: row.reviewed_commit ?? null,
    reviewStatus: row.review_status as ReviewStatus,
    postedComments: row.posted_comments ?? 0,
    unaddressedComments: row.unaddressed_comments ?? 0,
    commentReplies: row.comment_replies ?? 0,
    isDraft: !!row.is_draft,
    approvals: row.approvals ?? 0,
    reviewerCount: row.reviewer_count ?? 0,
    commentCount: row.comment_count ?? 0,
    unresolvedCommentCount: row.unresolved_comment_count ?? 0,
    myVote: row.my_vote ?? 0,
    updatedAt: row.updated_at
  }
}

export function upsertPullRequest(
  pr: Omit<
    PullRequest,
    | 'id'
    | 'reviewStatus'
    | 'reviewedCommit'
    | 'postedComments'
    | 'unaddressedComments'
    | 'commentReplies'
    | 'commentCount'
    | 'unresolvedCommentCount'
    | 'myVote'
  >
): number {
  const db = getDb()
  const result = db
    .prepare(
      `INSERT INTO pull_requests
         (ado_pr_id, repo, title, description, author, status, url, source_branch, target_branch, head_commit, is_draft, approvals, reviewer_count, updated_at, active)
       VALUES (@adoPrId, @repo, @title, @description, @author, @status, @url, @sourceBranch, @targetBranch, @headCommit, @isDraft, @approvals, @reviewerCount, @updatedAt, @active)
       ON CONFLICT(ado_pr_id, repo) DO UPDATE SET
         title = excluded.title,
         description = CASE WHEN excluded.description != '' THEN excluded.description ELSE pull_requests.description END,
         author = excluded.author,
         status = excluded.status,
         url = excluded.url,
         source_branch = excluded.source_branch,
         target_branch = excluded.target_branch,
         head_commit = CASE WHEN excluded.head_commit != '' THEN excluded.head_commit ELSE pull_requests.head_commit END,
         is_draft = excluded.is_draft,
         approvals = excluded.approvals,
         reviewer_count = excluded.reviewer_count,
         updated_at = excluded.updated_at,
         active = excluded.active RETURNING id`
    )
    .get({ ...pr, isDraft: pr.isDraft ? 1 : 0, active: pr.status === 'closed' ? 0 : 1 }) as {
    id: number
  }
  return result.id
}

/** Update the cached Azure DevOps comment-thread count for a PR. */
export function updatePrCommentCount(prId: number, count: number): void {
  getDb().prepare('UPDATE pull_requests SET comment_count = ? WHERE id = ?').run(count, prId)
}

/** Update cached Azure DevOps list metadata (draft, approvals, votes, comments). */
export function updatePrAdoMeta(
  prId: number,
  meta: {
    isDraft: boolean
    approvals: number
    reviewerCount: number
    commentCount: number
    unresolvedCommentCount: number
    myVote: number
  }
): void {
  getDb()
    .prepare(
      `UPDATE pull_requests
       SET is_draft = ?, approvals = ?, reviewer_count = ?, comment_count = ?, unresolved_comment_count = ?, my_vote = ?
       WHERE id = ?`
    )
    .run(
      meta.isDraft ? 1 : 0,
      meta.approvals,
      meta.reviewerCount,
      meta.commentCount,
      meta.unresolvedCommentCount,
      meta.myVote,
      prId
    )
}

const PR_SELECT = `
  SELECT p.*,
    (SELECT r.reviewed_commit FROM reviews r WHERE r.pr_id = p.id ORDER BY r.created_at DESC LIMIT 1) AS reviewed_commit,
    (SELECT COUNT(*) FROM comments c
       JOIN findings f ON f.id = c.finding_id
       JOIN reviews r ON r.id = f.review_id
       WHERE r.pr_id = p.id AND c.status = 'posted' AND c.ado_thread_id IS NOT NULL) AS posted_comments,
    (SELECT COUNT(*) FROM comments c
       JOIN findings f ON f.id = c.finding_id
       JOIN reviews r ON r.id = f.review_id
       WHERE r.pr_id = p.id AND c.status = 'posted' AND c.ado_thread_id IS NOT NULL
         AND COALESCE(c.reply_count, 0) = 0
         AND LOWER(COALESCE(c.thread_status, '')) NOT IN ('fixed', 'closed', 'wontfix', 'bydesign')
    ) AS unaddressed_comments,
    (SELECT COALESCE(SUM(c.reply_count), 0) FROM comments c
       JOIN findings f ON f.id = c.finding_id
       JOIN reviews r ON r.id = f.review_id
       WHERE r.pr_id = p.id AND c.status = 'posted') AS comment_replies
  FROM pull_requests p`

export function listPullRequests(
  repositoryProfileId = getSetting('activeRepositoryProfileId')
): PullRequest[] {
  if (!repositoryProfileId) return []
  const db = getDb()
  const rows = db
    .prepare(`${PR_SELECT} WHERE p.active = 1 AND p.repo = ? ORDER BY p.updated_at DESC`)
    .all(repositoryProfileId) as PrRow[]
  return rows.map(mapPr)
}

/** Mark all PRs inactive; the next sync re-activates those still present. */
export function markAllPullRequestsInactive(
  repositoryProfileId = getSetting('activeRepositoryProfileId')
): void {
  if (!repositoryProfileId) return
  getDb().prepare('UPDATE pull_requests SET active = 0 WHERE repo = ?').run(repositoryProfileId)
}

export function getPullRequest(id: number): PullRequest | null {
  const db = getDb()
  const row = db.prepare(`${PR_SELECT} WHERE p.id = ?`).get(id) as PrRow | undefined
  return row ? mapPr(row) : null
}

export function setReviewStatus(prId: number, status: ReviewStatus): void {
  getDb().prepare('UPDATE pull_requests SET review_status = ? WHERE id = ?').run(status, prId)
  // Reaching a fully-reviewed state (manually, via Approve, or once every
  // finding is triaged) means we've signed off on the PR at its current head,
  // so stamp the latest review with the current commit to clear staleness.
  if (status === 'reviewed') captureReviewedCommit(prId)
}

/**
 * Stamp the PR's most recent review with the PR's current head commit, so the
 * "changed since we reviewed it" (stale) check resets. Called whenever a PR
 * reaches the 'reviewed' state.
 */
export function captureReviewedCommit(prId: number): void {
  getDb()
    .prepare(
      `UPDATE reviews
         SET reviewed_commit = (SELECT head_commit FROM pull_requests WHERE id = @prId)
       WHERE id = (
         SELECT id FROM reviews WHERE pr_id = @prId ORDER BY created_at DESC LIMIT 1
       )`
    )
    .run({ prId })
}

// Posting starts the review but does not close the finding.
const derivedReviewStatus = `CASE
  WHEN NOT EXISTS (SELECT 1 FROM reviews r WHERE r.pr_id = pull_requests.id) THEN 'not_reviewed'
  WHEN NOT EXISTS (
    SELECT 1 FROM reviews r JOIN findings f ON f.review_id = r.id
    WHERE r.pr_id = pull_requests.id AND f.status = 'open'
  ) THEN 'reviewed'
  WHEN EXISTS (
    SELECT 1 FROM reviews r JOIN findings f ON f.review_id = r.id
    LEFT JOIN comments c ON c.finding_id = f.id
    WHERE r.pr_id = pull_requests.id AND (f.status != 'open' OR c.status = 'posted')
  ) THEN 'in_progress'
  ELSE 'review_pending' END`

/**
 * Recover PRs left in the 'reviewing' state by a review that never finished
 * (e.g. the app was quit or the main process restarted mid-review). Runs at
 * startup: a PR with open findings becomes 'in_progress', one whose findings are
 * all triaged becomes 'reviewed', otherwise it reverts to 'not_reviewed'.
 */
export function resetStuckReviews(): number {
  const result = getDb()
    .prepare(
      `UPDATE pull_requests SET review_status = ${derivedReviewStatus}
       WHERE review_status = 'reviewing'`
    )
    .run()
  return result.changes
}

/**
 * Derive and persist a PR's review status from its findings:
 *  - no review               -> 'not_reviewed'
 *  - review, no findings      -> 'reviewed' (clean)
 *  - findings, none triaged   -> 'review_pending' (AI reviewed, awaiting your look)
 *  - findings, some triaged   -> 'in_progress'
 *  - findings, all triaged    -> 'reviewed'
 * Open posted findings keep the review in progress until the thread closes.
 */
export function recomputeReviewStatus(prId: number): ReviewStatus {
  const db = getDb()
  const row = db
    .prepare(
      `UPDATE pull_requests SET review_status = ${derivedReviewStatus}
       WHERE id = ? AND EXISTS (SELECT 1 FROM reviews WHERE pr_id = pull_requests.id)
       RETURNING review_status`
    )
    .get(prId) as { review_status: ReviewStatus } | undefined
  const status = row?.review_status ?? 'not_reviewed'
  if (status === 'reviewed') captureReviewedCommit(prId)
  return status
}

/** The internal PR id that a finding belongs to, or null. */
export function getPrIdForFinding(findingId: number): number | null {
  const row = getDb()
    .prepare(
      `SELECT r.pr_id AS prId FROM findings f JOIN reviews r ON r.id = f.review_id WHERE f.id = ?`
    )
    .get(findingId) as { prId: number } | undefined
  return row?.prId ?? null
}

/**
 * Re-derive the status of every already-reviewed PR from its findings. Runs at
 * startup so the "reviewed only when fully triaged" rule applies to PRs that
 * were marked 'reviewed' before the rule existed.
 */
export function recomputeAllReviewStatuses(): void {
  getDb()
    .prepare(
      `UPDATE pull_requests SET review_status = ${derivedReviewStatus}
       WHERE review_status IN ('reviewed', 'in_progress', 'review_pending')
         AND EXISTS (SELECT 1 FROM reviews r WHERE r.pr_id = pull_requests.id)`
    )
    .run()
}

export function updatePullRequestDescription(prId: number, description: string): void {
  getDb().prepare('UPDATE pull_requests SET description = ? WHERE id = ?').run(description, prId)
}

// Update the PR fields that the author can change in Azure DevOps after the
// initial sync. Called by the Refresh button so the UI reflects the current PR.
export function updatePullRequestSummary(
  prId: number,
  summary: {
    title: string
    description: string
    sourceBranch: string
    targetBranch: string
    status: string
    isDraft: boolean
  }
): void {
  getDb()
    .prepare(
      `UPDATE pull_requests
       SET title = ?, description = ?, source_branch = ?, target_branch = ?, status = ?, is_draft = ?
       WHERE id = ?`
    )
    .run(
      summary.title,
      summary.description,
      summary.sourceBranch,
      summary.targetBranch,
      summary.status,
      summary.isDraft ? 1 : 0,
      prId
    )
}

export function updatePullRequestHeadCommit(prId: number, commit: string): void {
  getDb().prepare('UPDATE pull_requests SET head_commit = ? WHERE id = ?').run(commit, prId)
}

// ---- reviews & findings ----

export interface NewFinding {
  publicId: string
  bucket: FindingBucket
  title: string
  description: string
  filePath: string | null
  line: number | null
}

// A note from another model that agrees with / adds to an existing finding.
export interface FindingContribution {
  publicId: string
  note: string
}

export interface ReviewRunInput {
  settings: ReviewRunSettings
  contributedFindings: string[]
}

/**
 * Store a model's review of a PR. Reviews accumulate per model: re-running the
 * SAME model replaces only its own findings, while other models' findings (and
 * their triage/comments) are left intact. Findings that already have a posted
 * comment are preserved across re-reviews so the comment stays linked to the
 * finding that sourced it. New findings are given PR-unique public ids so they
 * never collide with those raised by another agent.
 */
export function createReview(
  prId: number,
  model: string,
  findings: NewFinding[],
  rawResponse: string,
  reviewedCommit = '',
  run?: ReviewRunInput
): number {
  const db = getDb()
  const tx = db.transaction(() => {
    // Reuse this model's existing review row (if any) so we can keep the
    // findings that already have a posted comment.
    const existing = db
      .prepare(
        'SELECT id FROM reviews WHERE pr_id = ? AND model = ? ORDER BY created_at DESC LIMIT 1'
      )
      .get(prId, model) as { id: number } | undefined

    let reviewId: number
    if (existing) {
      reviewId = existing.id
      // Drop this review's transient findings, but keep any that have a queued or posted
      // comment or OpenCode work session so their source finding, triage, and
      // resumable work survive the re-review.
      if (!run?.settings.followUp)
        db.prepare(
          `DELETE FROM findings
         WHERE review_id = @reviewId
           AND review_queued = 0
           AND id NOT IN (
             SELECT c.finding_id FROM comments c
             WHERE c.finding_id IN (SELECT id FROM findings WHERE review_id = @reviewId)
               AND c.status = 'posted'
           )
           AND id NOT IN (
             SELECT h.finding_id FROM opencode_handoffs h
             WHERE h.finding_id IS NOT NULL
           )`
        ).run({ reviewId })
      db.prepare(
        `UPDATE reviews SET raw_response = ?, reviewed_commit = ?, created_at = datetime('now')
         WHERE id = ?`
      ).run(rawResponse, reviewedCommit, reviewId)
    } else {
      reviewId = Number(
        db
          .prepare(
            `INSERT INTO reviews(pr_id, model, status, raw_response, reviewed_commit)
             VALUES(?, ?, 'complete', ?, ?)`
          )
          .run(prId, model, rawResponse, reviewedCommit).lastInsertRowid
      )
    }

    // Collect public ids already in use on this PR (other models + preserved
    // posted findings) so we can renumber colliding new ids to stay unique.
    const usedRows = db
      .prepare(
        `SELECT f.public_id AS pid FROM findings f
         JOIN reviews r ON r.id = f.review_id WHERE r.pr_id = ?`
      )
      .all(prId) as Array<{ pid: string }>
    const used = new Set(usedRows.map((r) => r.pid))
    let counter = 1
    const nextId = (): string => {
      let id = `F-${String(counter).padStart(3, '0')}`
      while (used.has(id)) {
        counter++
        id = `F-${String(counter).padStart(3, '0')}`
      }
      used.add(id)
      counter++
      return id
    }

    const insert = db.prepare(
      `INSERT INTO findings(review_id, public_id, bucket, title, description, file_path, line, model, contributors, source_commit)
       VALUES(@reviewId, @publicId, @bucket, @title, @description, @filePath, @line, @model, '[]', @reviewedCommit)`
    )
    const createdFindingIds: string[] = []
    for (const f of findings) {
      const publicId =
        f.publicId && !used.has(f.publicId) ? (used.add(f.publicId), f.publicId) : nextId()
      insert.run({ reviewId, ...f, publicId, model, reviewedCommit })
      createdFindingIds.push(publicId)
    }

    if (run) {
      db.prepare(
        `INSERT INTO review_runs
          (pr_id, model, reviewed_commit, settings_json, created_findings, contributed_findings)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        prId,
        model,
        reviewedCommit,
        JSON.stringify(run.settings),
        JSON.stringify(createdFindingIds),
        JSON.stringify(run.contributedFindings)
      )
    }
    return reviewId
  })
  return tx()
}

/**
 * Insert a single ad-hoc finding raised outside the review agent (e.g. created
 * from the chat window). It's attached to the given model's review row for this
 * PR — reusing it if present, or creating one if the model hasn't reviewed yet —
 * without disturbing any existing findings. Returns the created finding.
 */
export function addManualFinding(prId: number, model: string, finding: NewFinding): Finding {
  const db = getDb()
  const tx = db.transaction(() => {
    let review = db
      .prepare(
        'SELECT id FROM reviews WHERE pr_id = ? AND model = ? ORDER BY created_at DESC LIMIT 1'
      )
      .get(prId, model) as { id: number } | undefined
    if (!review) {
      const head =
        (
          db.prepare('SELECT head_commit FROM pull_requests WHERE id = ?').get(prId) as
            { head_commit: string | null } | undefined
        )?.head_commit ?? ''
      const reviewId = Number(
        db
          .prepare(
            `INSERT INTO reviews(pr_id, model, status, raw_response, reviewed_commit)
             VALUES(?, ?, 'complete', '', ?)`
          )
          .run(prId, model, head).lastInsertRowid
      )
      review = { id: reviewId }
    }

    // Give the finding a PR-unique public id so it can't collide with any raised
    // by the review agent or another model.
    const usedRows = db
      .prepare(
        `SELECT f.public_id AS pid FROM findings f
         JOIN reviews r ON r.id = f.review_id WHERE r.pr_id = ?`
      )
      .all(prId) as Array<{ pid: string }>
    const used = new Set(usedRows.map((r) => r.pid))
    let counter = 1
    let publicId = `F-${String(counter).padStart(3, '0')}`
    while (used.has(publicId)) {
      counter++
      publicId = `F-${String(counter).padStart(3, '0')}`
    }

    const insertedId = Number(
      db
        .prepare(
          `INSERT INTO findings(review_id, public_id, bucket, title, description, file_path, line, model, contributors, source_commit)
           VALUES(@reviewId, @publicId, @bucket, @title, @description, @filePath, @line, @model, '[]',
             (SELECT head_commit FROM pull_requests WHERE id = @prId))`
        )
        .run({
          reviewId: review.id,
          prId,
          publicId,
          model,
          bucket: finding.bucket,
          title: finding.title,
          description: finding.description,
          filePath: finding.filePath,
          line: finding.line
        }).lastInsertRowid
    )
    return insertedId
  })
  const insertedId = tx()
  const created = getFinding(insertedId)
  if (!created) throw new Error('Failed to create finding')
  return created
}

/**
 * Record that other models contributed to existing findings (agreed with or
 * added to them). Adds the contributing model to each finding's contributor list
 * and appends its note to the description.
 */
export function applyContributions(
  prId: number,
  model: string,
  contributions: FindingContribution[]
): void {
  if (contributions.length === 0) return
  const db = getDb()
  const tx = db.transaction(() => {
    for (const c of contributions) {
      const row = db
        .prepare(
          `SELECT f.id AS id, f.contributors AS contributors, f.description AS description
           FROM findings f JOIN reviews r ON r.id = f.review_id
           WHERE r.pr_id = ? AND f.public_id = ? LIMIT 1`
        )
        .get(prId, c.publicId) as
        { id: number; contributors: string | null; description: string } | undefined
      if (!row) continue
      let contributors: string[] = []
      try {
        const parsed = JSON.parse(row.contributors ?? '[]')
        if (Array.isArray(parsed))
          contributors = parsed.filter((m): m is string => typeof m === 'string')
      } catch {
        contributors = []
      }
      // Already recorded this model's contribution (e.g. on a re-run) — skip so
      // the note isn't appended twice.
      if (contributors.includes(model)) continue
      contributors.push(model)
      const note = c.note.trim()
      const description = note
        ? `${row.description}\n\n[${model} also flagged this: ${note}]`
        : row.description
      db.prepare('UPDATE findings SET contributors = ?, description = ? WHERE id = ?').run(
        JSON.stringify(contributors),
        description,
        row.id
      )
    }
  })
  tx()
}

interface FindingRow {
  id: number
  review_id: number
  source_commit: string | null
  anchor_commit: string | null
  review_queued: number
  public_id: string
  bucket: string
  title: string
  description: string
  file_path: string | null
  line: number | null
  status: string
  explanation: string | null
  model: string | null
  contributors: string | null
}

interface CommentRow {
  id: number
  finding_id: number
  draft_text: string
  status: string
  posted_at: string | null
  ado_thread_id: number | null
  thread_status: string | null
  reply_count: number | null
  thread_replies: string | null
}

function mapComment(row: CommentRow): Comment {
  let replies: Comment['replies'] = []
  if (row.thread_replies) {
    try {
      replies = JSON.parse(row.thread_replies) as Comment['replies']
    } catch {
      replies = []
    }
  }
  return {
    id: row.id,
    findingId: row.finding_id,
    draftText: row.draft_text,
    status: row.status as Comment['status'],
    postedAt: row.posted_at,
    threadId: row.ado_thread_id,
    threadStatus: row.thread_status ?? null,
    replyCount: row.reply_count ?? 0,
    replies
  }
}

function mapFinding(row: FindingRow, comment: Comment | null): Finding {
  let contributors: string[] = []
  if (row.contributors) {
    try {
      const parsed = JSON.parse(row.contributors)
      if (Array.isArray(parsed))
        contributors = parsed.filter((m): m is string => typeof m === 'string')
    } catch {
      contributors = []
    }
  }
  return {
    id: row.id,
    reviewId: row.review_id,
    anchorCommit: row.anchor_commit || row.source_commit || null,
    reviewQueued: row.review_queued === 1,
    publicId: row.public_id,
    bucket: row.bucket as FindingBucket,
    title: row.title,
    description: row.description,
    filePath: row.file_path,
    line: row.line,
    status: row.status as FindingStatus,
    explanation: row.explanation,
    comment,
    model: row.model ?? '',
    contributors
  }
}

export function getReviewById(
  reviewId: number
): { id: number; prId: number; reviewedCommit: string } | null {
  const db = getDb()
  const row = db
    .prepare('SELECT id, pr_id, reviewed_commit FROM reviews WHERE id = ?')
    .get(reviewId) as { id: number; pr_id: number; reviewed_commit: string } | undefined
  return row ? { id: row.id, prId: row.pr_id, reviewedCommit: row.reviewed_commit ?? '' } : null
}

export function getReviewForPr(prId: number): Review | null {
  const db = getDb()
  // The most recent review anchors the returned object's metadata, but we
  // aggregate findings from every model that has reviewed this PR.
  const review = db
    .prepare('SELECT * FROM reviews WHERE pr_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(prId) as
    { id: number; pr_id: number; model: string; created_at: string; status: string } | undefined
  if (!review) return null

  const findingRows = db
    .prepare(
      `SELECT f.* FROM findings f
       JOIN reviews r ON r.id = f.review_id
       WHERE r.pr_id = ?
       ORDER BY f.id ASC`
    )
    .all(prId) as FindingRow[]

  const findings: Finding[] = findingRows.map((fr) => {
    const commentRow = db.prepare('SELECT * FROM comments WHERE finding_id = ?').get(fr.id) as
      CommentRow | undefined
    return mapFinding(fr, commentRow ? mapComment(commentRow) : null)
  })

  return {
    id: review.id,
    prId: review.pr_id,
    model: review.model,
    createdAt: review.created_at,
    status: review.status as Review['status'],
    findings
  }
}

const followUpSchema = z.object({
  base: z.string(),
  checks: z.array(
    z.object({
      threadId: z.number().optional(),
      publicId: z.string(),
      title: z.string(),
      verdict: z.enum(['resolved', 'unresolved', 'unclear']),
      explanation: z.string()
    })
  )
})

/**
 * List every immutable review pass on a PR, newest first, including its
 * configuration snapshot and findings attribution.
 */
export function listReviewSummaries(prId: number): ReviewSummary[] {
  const db = getDb()
  const runs = db
    .prepare(
      `SELECT id, model, created_at, reviewed_commit, settings_json,
              created_findings, contributed_findings
       FROM review_runs
       WHERE pr_id = ?
       ORDER BY created_at DESC, id DESC`
    )
    .all(prId) as Array<{
    id: number
    model: string
    created_at: string
    reviewed_commit: string | null
    settings_json: string | null
    created_findings: string | null
    contributed_findings: string | null
  }>

  const parseStringArray = (value: string | null): string[] => {
    try {
      const parsed = JSON.parse(value ?? '[]')
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : []
    } catch {
      return []
    }
  }

  const parseSettings = (value: string | null): ReviewRunSettings | null => {
    if (!value) return null
    try {
      const parsed = JSON.parse(value) as Record<string, unknown>
      if (!parsed || typeof parsed !== 'object') return null
      if (parsed.depth !== 'quick' && parsed.depth !== 'intensive') return null
      if (
        !Array.isArray(parsed.models) ||
        !parsed.models.every((model) => typeof model === 'string')
      ) {
        return null
      }
      if (!Array.isArray(parsed.skills)) return null

      const skills: ReviewSkillSnapshot[] = []
      for (const value of parsed.skills) {
        if (!value || typeof value !== 'object') return null
        const skill = value as Record<string, unknown>
        if (
          typeof skill.id !== 'string' ||
          typeof skill.name !== 'string' ||
          typeof skill.instructions !== 'string' ||
          (skill.source !== 'builtin' && skill.source !== 'user')
        ) {
          return null
        }
        const filePatterns = Array.isArray(skill.filePatterns)
          ? skill.filePatterns.filter((pattern): pattern is string => typeof pattern === 'string')
          : []
        const toolAllowlist = Array.isArray(skill.toolAllowlist)
          ? skill.toolAllowlist.filter((tool): tool is string => typeof tool === 'string')
          : []
        skills.push({
          id: skill.id,
          name: skill.name,
          description: typeof skill.description === 'string' ? skill.description : '',
          source: skill.source,
          version: typeof skill.version === 'string' ? skill.version : null,
          instructions: skill.instructions,
          instructionsOverridden: skill.instructionsOverridden === true,
          filePatterns,
          toolAllowlist
        })
      }

      return {
        ...(parsed.followUp ? { followUp: followUpSchema.parse(parsed.followUp) } : {}),
        ...(parsed.authorReplyDates
          ? {
              authorReplyDates: z
                .record(z.string(), z.array(z.string().nullable()))
                .parse(parsed.authorReplyDates)
            }
          : {}),
        depth: parsed.depth,
        models: [...parsed.models],
        skills
      }
    } catch {
      return null
    }
  }

  return runs.map((run) => {
    return {
      id: run.id,
      model: run.model,
      createdAt: run.created_at,
      reviewedCommit: run.reviewed_commit ?? null,
      settings: parseSettings(run.settings_json),
      createdFindings: parseStringArray(run.created_findings),
      contributedFindings: parseStringArray(run.contributed_findings)
    }
  })
}

export function findingSourceCommit(findingId: number): string {
  const row = getDb().prepare('SELECT source_commit FROM findings WHERE id = ?').get(findingId) as
    { source_commit: string | null } | undefined
  const commit = row?.source_commit
  if (!commit)
    throw new Error('This finding has no recorded source commit. Locate its line before posting.')
  return commit
}

export function getFinding(findingId: number): Finding | null {
  const db = getDb()
  const fr = db.prepare('SELECT * FROM findings WHERE id = ?').get(findingId) as
    FindingRow | undefined
  if (!fr) return null
  const commentRow = db.prepare('SELECT * FROM comments WHERE finding_id = ?').get(findingId) as
    CommentRow | undefined
  return mapFinding(fr, commentRow ? mapComment(commentRow) : null)
}

export function setFindingLine(findingId: number, head: string, line: number): void {
  const result = getDb()
    .prepare(
      `UPDATE findings SET line = @line, anchor_commit = @head
    WHERE id = @findingId AND (line IS NULL OR line <= 0 OR COALESCE(anchor_commit, source_commit, '') != @head)
    AND status = 'open'
    AND NOT EXISTS (SELECT 1 FROM comments WHERE finding_id = findings.id AND status = 'posted')
    AND EXISTS (SELECT 1 FROM reviews r JOIN pull_requests p ON p.id = r.pr_id
      WHERE r.id = findings.review_id AND p.head_commit = @head)`
    )
    .run({ line, findingId, head })
  if (!result.changes)
    throw new Error('This finding or PR changed. Refresh before choosing a line.')
}

export function setFindingStatus(findingId: number, status: FindingStatus): void {
  if (!['open', 'resolved', 'dismissed'].includes(status))
    throw new Error('Invalid finding status.')
  const result = getDb()
    .prepare(
      `UPDATE findings SET status = @status,
    review_queued = CASE WHEN @status = 'open' THEN review_queued ELSE 0 END
    WHERE id = @findingId AND NOT EXISTS (
      SELECT 1 FROM comments WHERE finding_id = @findingId AND status = 'posted'
      AND (ado_thread_id IS NOT NULL OR @status = 'dismissed')
    )`
    )
    .run({ status, findingId })
  if (!result.changes)
    throw new Error(
      'Finding unavailable or already posted. Use the conversation status for posted findings.'
    )
}

export function setFindingExplanation(findingId: number, explanation: string): void {
  getDb().prepare('UPDATE findings SET explanation = ? WHERE id = ?').run(explanation, findingId)
}

export function upsertComment(findingId: number, draftText: string): void {
  getDb()
    .prepare(
      `INSERT INTO comments(finding_id, draft_text, status) VALUES(?, ?, 'draft')
       ON CONFLICT(finding_id) DO UPDATE SET draft_text = excluded.draft_text`
    )
    .run(findingId, draftText)
}

export function validateReviewDrafts(
  prId: number,
  head: string,
  drafts: GitHubReviewDraft[]
): Finding[] {
  const review = getReviewForPr(prId)
  const seen = new Set<number>()
  return drafts.map(({ findingId, path, line, body }) => {
    const finding = review?.findings.find((f) => f.id === findingId)
    if (
      seen.has(findingId) ||
      !finding ||
      finding.status !== 'open' ||
      finding.comment?.status !== 'draft' ||
      finding.comment.draftText.trim() !== body ||
      finding.filePath?.replace(/^\/+/, '') !== path ||
      finding.line !== line
    ) {
      throw new Error('The selected drafts have changed. Refresh and check your selection.')
    }
    if (finding.anchorCommit !== head)
      throw new Error(
        `${path}:${line} was reviewed on an older commit. Locate the line on the latest diff before submitting.`
      )
    seen.add(findingId)
    return finding
  })
}

export function setReviewQueued(prId: number, ids: number[], queued: boolean): void {
  const db = getDb()
  const update = db.prepare(`UPDATE findings SET review_queued = @queued
    WHERE id = @id AND review_id IN (SELECT id FROM reviews WHERE pr_id = @prId)
      AND (@queued = 0 OR (status = 'open' AND line > 0 AND file_path IS NOT NULL
        AND COALESCE(anchor_commit,source_commit) = (SELECT head_commit FROM pull_requests WHERE id = @prId)
        AND EXISTS (SELECT 1 FROM comments c WHERE c.finding_id = findings.id
          AND c.status = 'draft' AND trim(c.draft_text) != '')))`)
  db.transaction(() => {
    for (const id of ids) {
      if (!update.run({ id, prId, queued: Number(queued) }).changes)
        throw new Error('This draft changed. Refresh the PR before updating the queue.')
    }
  })()
}

export function markReviewDraftsPosted(drafts: GitHubReviewDraft[]): void {
  const db = getDb()
  db.transaction(() => {
    for (const draft of drafts) {
      markCommentPosted(draft.findingId, null)
    }
  })()
}

export function markCommentPosted(findingId: number, threadId: number | null): void {
  const db = getDb()
  db.transaction(() => {
    db.prepare(
      `UPDATE comments SET status = 'posted', posted_at = datetime('now'), ado_thread_id = ?
       WHERE finding_id = ?`
    ).run(threadId, findingId)
    db.prepare("UPDATE findings SET status = 'open', review_queued = 0 WHERE id = ?").run(findingId)
  })()
}

/** Posted comments linked to a remote conversation. */
export function getPostedCommentsForPr(
  prId: number
): Array<{ findingId: number; threadId: number }> {
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT c.finding_id AS findingId, c.ado_thread_id AS threadId
       FROM comments c
       JOIN findings f ON f.id = c.finding_id
       JOIN reviews r ON r.id = f.review_id
       WHERE r.pr_id = ? AND c.status = 'posted' AND c.ado_thread_id IS NOT NULL`
    )
    .all(prId) as Array<{ findingId: number; threadId: number }>
  return rows
}

export function updateCommentThreadState(
  findingId: number,
  threadStatus: string | null,
  replyCount: number,
  replies: Array<{ author: string; text: string; date: string | null }> = []
): void {
  const db = getDb()
  db.transaction(() => {
    db.prepare(
      'UPDATE comments SET thread_status = COALESCE(?,thread_status), reply_count = ?, thread_replies = ? WHERE finding_id = ?'
    ).run(threadStatus, replyCount, JSON.stringify(replies), findingId)
    if (!threadStatus) return
    const status = threadIsTerminal(threadStatus) ? 'resolved' : 'open'
    const changed = db
      .prepare(
        `UPDATE findings SET status = @status WHERE id = @findingId AND status != @status
    AND EXISTS (SELECT 1 FROM comments WHERE finding_id = @findingId AND status = 'posted' AND ado_thread_id IS NOT NULL)`
      )
      .run({ status, findingId })
    // A remote status change is not a sign-off on any newer commits.
    if (changed.changes)
      db.prepare(
        `UPDATE pull_requests SET review_status = ${derivedReviewStatus}
    WHERE id = ? AND review_status IN ('reviewed','in_progress','review_pending')`
      ).run(getPrIdForFinding(findingId))
  })()
}

/** PR ids that have at least one posted comment thread. */
export function getPrIdsWithPostedComments(
  repositoryProfileId = getSetting('activeRepositoryProfileId')
): number[] {
  if (!repositoryProfileId) return []
  const db = getDb()
  const rows = db
    .prepare(
      `SELECT DISTINCT pc.pr_id AS prId
       FROM posted_comments pc
       JOIN pull_requests p ON p.id = pc.pr_id
       WHERE p.repo = ?`
    )
    .all(repositoryProfileId) as Array<{ prId: number }>
  return rows.map((r) => r.prId)
}

// ---- posted comments (PR-level history that survives re-reviews) ----

interface PostedCommentRow {
  id: number
  pr_id: number
  ado_thread_id: number
  finding_public_id: string | null
  finding_title: string | null
  bucket: string | null
  comment_text: string
  posted_at: string | null
  thread_status: string | null
  reply_count: number | null
  thread_replies: string | null
  updated_at: string | null
}

function mapPostedComment(row: PostedCommentRow): PostedComment {
  let replies: PostedComment['replies'] = []
  if (row.thread_replies) {
    try {
      replies = JSON.parse(row.thread_replies) as PostedComment['replies']
    } catch {
      replies = []
    }
  }
  return {
    id: row.id,
    prId: row.pr_id,
    threadId: row.ado_thread_id,
    findingPublicId: row.finding_public_id,
    findingTitle: row.finding_title,
    bucket: (row.bucket as FindingBucket | null) ?? null,
    commentText: row.comment_text,
    postedAt: row.posted_at,
    threadStatus: row.thread_status ?? null,
    replyCount: row.reply_count ?? 0,
    replies,
    updatedAt: row.updated_at
  }
}

/** Record (or refresh) a comment we posted to Azure DevOps for a PR. */
export function recordPostedComment(entry: {
  prId: number
  threadId: number
  findingPublicId: string | null
  findingTitle: string | null
  bucket: string | null
  commentText: string
}): void {
  getDb()
    .prepare(
      `INSERT INTO posted_comments
         (pr_id, ado_thread_id, finding_public_id, finding_title, bucket, comment_text, posted_at)
       VALUES (@prId, @threadId, @findingPublicId, @findingTitle, @bucket, @commentText, datetime('now'))
       ON CONFLICT(pr_id, ado_thread_id) DO UPDATE SET
         finding_public_id = excluded.finding_public_id,
         finding_title = excluded.finding_title,
         bucket = excluded.bucket,
         comment_text = excluded.comment_text`
    )
    .run(entry)
}

/** Update the remote thread status and replies for a posted comment. */
export function updatePostedCommentThreadState(
  prId: number,
  threadId: number,
  threadStatus: string | null,
  replyCount: number,
  replies: Array<{ author: string; text: string; date: string | null }> = []
): void {
  getDb()
    .prepare(
      `UPDATE posted_comments
       SET thread_status = ?, reply_count = ?, thread_replies = ?, updated_at = datetime('now')
       WHERE pr_id = ? AND ado_thread_id = ?`
    )
    .run(threadStatus, replyCount, JSON.stringify(replies), prId, threadId)
}

/** All comments posted for a PR, oldest first. */
export function listPostedComments(prId: number): PostedComment[] {
  const db = getDb()
  const rows = db
    .prepare('SELECT * FROM posted_comments WHERE pr_id = ? ORDER BY posted_at ASC, id ASC')
    .all(prId) as PostedCommentRow[]
  return rows.map(mapPostedComment)
}

// ---- per-PR chat ----

// Cap how many visible turns we retain per PR so the table can't grow unbounded.
const MAX_CHAT_MESSAGES = 200

/** The persisted chat conversation for a PR, oldest first. */
export function listChatMessages(prId: number): ChatMessage[] {
  const rows = getDb()
    .prepare(
      `SELECT m.role, m.content, m.source, m.finding_id, f.public_id AS finding_public_id
       FROM chat_messages m
       LEFT JOIN findings f ON f.id = m.finding_id
       WHERE m.pr_id = ?
       ORDER BY m.id ASC`
    )
    .all(prId) as Array<{
    role: string
    content: string
    source: string
    finding_id: number | null
    finding_public_id: string | null
  }>
  return rows.map((row) => ({
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: row.content,
    source: row.source === 'opencode' ? 'opencode' : 'botspector',
    ...(row.finding_id != null
      ? { findingId: row.finding_id, findingPublicId: row.finding_public_id ?? undefined }
      : {})
  }))
}

/** Append visible turns to a PR's chat and trim to the retention cap. */
export function addChatMessages(prId: number, messages: ChatMessage[]): void {
  if (messages.length === 0) return
  const db = getDb()
  const tx = db.transaction(() => {
    const insert = db.prepare(
      'INSERT INTO chat_messages(pr_id, role, content, source, finding_id) VALUES(?, ?, ?, ?, ?)'
    )
    for (const m of messages) {
      insert.run(prId, m.role, m.content, m.source ?? 'botspector', m.findingId ?? null)
    }
    // Keep only the most recent MAX_CHAT_MESSAGES rows for this PR.
    db.prepare(
      `DELETE FROM chat_messages
       WHERE pr_id = ? AND id NOT IN (
         SELECT id FROM chat_messages WHERE pr_id = ? ORDER BY id DESC LIMIT ?
       )`
    ).run(prId, prId, MAX_CHAT_MESSAGES)
  })
  tx()
}

/** Delete a PR's entire chat conversation. */
export function clearChatMessages(prId: number): void {
  getDb().prepare('DELETE FROM chat_messages WHERE pr_id = ?').run(prId)
}

// ---- OpenCode handoffs ----

interface OpenCodeHandoffRow {
  pr_id: number
  finding_id: number | null
  finding_public_id: string | null
  session_id: string
  worktree_path: string
  branch_name: string
  base_commit: string
  last_pushed_commit: string | null
  seed_message_id: string | null
  last_synced_message_id: string | null
  changed_files_json: string
  fix_verdict: string | null
  fix_explanation: string | null
  fix_checked_at: string | null
  pr_verdict: string | null
  pr_explanation: string | null
  pr_checked_at: string | null
  pr_checked_commit: string | null
  created_at: string
  last_synced_at: string | null
}

export interface StoredOpenCodeHandoff extends OpenCodeHandoff {
  seedMessageId: string | null
  lastSyncedMessageId: string | null
}

function mapOpenCodeHandoff(row: OpenCodeHandoffRow): StoredOpenCodeHandoff {
  let changedFiles: OpenCodeChangedFile[] = []
  try {
    const parsed = JSON.parse(row.changed_files_json) as unknown
    if (Array.isArray(parsed)) changedFiles = parsed as OpenCodeChangedFile[]
  } catch {
    changedFiles = []
  }
  return {
    findingId: row.finding_id,
    findingPublicId: row.finding_public_id,
    sessionId: row.session_id,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    baseCommit: row.base_commit,
    lastPushedCommit: row.last_pushed_commit,
    seedMessageId: row.seed_message_id,
    lastSyncedMessageId: row.last_synced_message_id,
    changedFiles,
    fixAssessment:
      row.fix_verdict && row.fix_explanation && row.fix_checked_at
        ? {
            verdict:
              row.fix_verdict === 'resolved' || row.fix_verdict === 'unresolved'
                ? row.fix_verdict
                : 'unclear',
            explanation: row.fix_explanation,
            checkedAt: row.fix_checked_at
          }
        : null,
    prAssessment:
      row.pr_verdict && row.pr_explanation && row.pr_checked_at && row.pr_checked_commit
        ? {
            verdict:
              row.pr_verdict === 'resolved' || row.pr_verdict === 'unresolved'
                ? row.pr_verdict
                : 'unclear',
            explanation: row.pr_explanation,
            checkedAt: row.pr_checked_at,
            checkedCommit: row.pr_checked_commit
          }
        : null,
    createdAt: row.created_at,
    lastSyncedAt: row.last_synced_at
  }
}

const OPEN_CODE_HANDOFF_SELECT = `
  SELECT h.*, f.public_id AS finding_public_id
  FROM opencode_handoffs h
  LEFT JOIN findings f ON f.id = h.finding_id`

export function getOpenCodeHandoffForFinding(findingId: number): StoredOpenCodeHandoff | null {
  const row = getDb()
    .prepare(`${OPEN_CODE_HANDOFF_SELECT} WHERE h.finding_id = ?`)
    .get(findingId) as OpenCodeHandoffRow | undefined
  return row ? mapOpenCodeHandoff(row) : null
}

export function listOpenCodeHandoffs(prId: number): StoredOpenCodeHandoff[] {
  const rows = getDb()
    .prepare(`${OPEN_CODE_HANDOFF_SELECT} WHERE h.pr_id = ? ORDER BY h.created_at, h.id`)
    .all(prId) as OpenCodeHandoffRow[]
  return rows.map(mapOpenCodeHandoff)
}

export function createOpenCodeHandoff(
  prId: number,
  findingId: number,
  input: {
    sessionId: string
    worktreePath: string
    branchName: string
    baseCommit: string
    seedMessageId: string | null
  }
): StoredOpenCodeHandoff {
  if (getPrIdForFinding(findingId) !== prId) {
    throw new Error('The OpenCode finding does not belong to this pull request.')
  }
  getDb()
    .prepare(
      `INSERT INTO opencode_handoffs
        (pr_id, finding_id, session_id, worktree_path, branch_name, base_commit, seed_message_id,
          last_synced_message_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      prId,
      findingId,
      input.sessionId,
      input.worktreePath,
      input.branchName,
      input.baseCommit,
      input.seedMessageId,
      input.seedMessageId
    )
  const handoff = getOpenCodeHandoffForFinding(findingId)
  if (!handoff) throw new Error('Could not save the OpenCode handoff.')
  return handoff
}

export function applyOpenCodeSync(
  findingId: number,
  messages: ChatMessage[],
  lastMessageId: string | null,
  changedFiles: OpenCodeChangedFile[]
): StoredOpenCodeHandoff {
  const db = getDb()
  const existing = getOpenCodeHandoffForFinding(findingId)
  if (!existing) throw new Error('OpenCode handoff not found.')
  const prId = getPrIdForFinding(findingId)
  if (prId == null) throw new Error('OpenCode finding not found.')
  db.transaction(() => {
    if (messages.length > 0) {
      const insert = db.prepare(
        `INSERT INTO chat_messages(pr_id, role, content, source, finding_id)
         VALUES(?, ?, ?, ?, ?)`
      )
      for (const message of messages) {
        insert.run(prId, message.role, message.content, 'opencode', findingId)
      }
      db.prepare(
        `DELETE FROM chat_messages
         WHERE pr_id = ? AND id NOT IN (
           SELECT id FROM chat_messages WHERE pr_id = ? ORDER BY id DESC LIMIT ?
         )`
      ).run(prId, prId, MAX_CHAT_MESSAGES)
    }
    db.prepare(
      `UPDATE opencode_handoffs
      SET last_synced_message_id = ?, changed_files_json = ?, last_synced_at = datetime('now'),
          fix_verdict = NULL, fix_explanation = NULL, fix_checked_at = NULL
       WHERE finding_id = ?`
    ).run(lastMessageId, JSON.stringify(changedFiles), findingId)
  })()
  const handoff = getOpenCodeHandoffForFinding(findingId)
  if (!handoff) throw new Error('OpenCode handoff not found.')
  return handoff
}

export function setOpenCodeFixAssessment(
  findingId: number,
  assessment: ResolutionAssessment
): StoredOpenCodeHandoff {
  getDb()
    .prepare(
      `UPDATE opencode_handoffs
       SET fix_verdict = ?, fix_explanation = ?, fix_checked_at = datetime('now')
       WHERE finding_id = ?`
    )
    .run(assessment.verdict, assessment.explanation, findingId)
  const handoff = getOpenCodeHandoffForFinding(findingId)
  if (!handoff) throw new Error('OpenCode handoff not found.')
  return handoff
}

export function setOpenCodePrAssessment(
  findingId: number,
  assessment: ResolutionAssessment,
  checkedCommit: string
): StoredOpenCodeHandoff {
  getDb()
    .prepare(
      `UPDATE opencode_handoffs
       SET pr_verdict = ?, pr_explanation = ?, pr_checked_at = datetime('now'),
           pr_checked_commit = ?
       WHERE finding_id = ?`
    )
    .run(assessment.verdict, assessment.explanation, checkedCommit, findingId)
  const handoff = getOpenCodeHandoffForFinding(findingId)
  if (!handoff) throw new Error('OpenCode handoff not found.')
  return handoff
}

export function setOpenCodeLastPushedCommit(
  findingId: number,
  commit: string
): StoredOpenCodeHandoff {
  getDb()
    .prepare('UPDATE opencode_handoffs SET last_pushed_commit = ? WHERE finding_id = ?')
    .run(commit, findingId)
  const handoff = getOpenCodeHandoffForFinding(findingId)
  if (!handoff) throw new Error('OpenCode handoff not found.')
  return handoff
}

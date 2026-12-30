// Shared types used across main, preload, and renderer.

export type FindingBucket = 'Blocking' | 'High' | 'Medium' | 'Low' | 'Nit'

export const FINDING_BUCKETS: FindingBucket[] = ['Blocking', 'High', 'Medium', 'Low', 'Nit']

export type FindingStatus = 'open' | 'resolved' | 'dismissed'

export type CommentStatus = 'draft' | 'posted'

export type ReviewStatus =
  | 'not_reviewed'
  | 'reviewing'
  | 'review_pending'
  | 'in_progress'
  | 'reviewed'
  | 'declined'
  | 'error'

export type ReviewDepth = 'quick' | 'intensive'
export type ReviewScope = 'full' | 'follow-up'

export interface RepositoryProfile {
  provider: 'azure' | 'github'
  id: string
  nickname: string
  adoOrg: string
  adoProject: string
  adoRepo: string
  myIdentity: string
  localCheckoutPath: string
}

export interface RepositoryProfileSummary extends RepositoryProfile {
  hasAdoPat: boolean
  hasGitHubPat: boolean
}

export interface RepositoryProfileInput {
  provider?: RepositoryProfile['provider']
  nickname: string
  adoOrg: string
  adoProject: string
  adoRepo: string
  myIdentity: string
  localCheckoutPath?: string
  pat?: string
  patSourceProfileId?: string
}

export interface Settings {
  adoOrg: string
  adoProject: string
  adoRepo: string
  repositoryProfiles: RepositoryProfileSummary[]
  activeRepositoryProfileId: string | null
  model: string
  myIdentity: string
  hasAdoPat: boolean
  copilotConnected: boolean
}

export type GitHubReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'

export interface GitHubReviewDraft {
  findingId: number
  path: string
  line: number
  body: string
}

export interface PendingGitHubReview {
  id: string
  reviewId: number
  commit: string | null
  body: string
  comments: {
    id: string
    path: string
    line: number | null
    body: string
    outdated: boolean
    reply: boolean
  }[]
}

// An interrupted submission may already have staged some of the selected drafts.
export function unstagedDrafts<T extends Pick<GitHubReviewDraft, 'path' | 'line' | 'body'>>(
  drafts: T[],
  pending: PendingGitHubReview
): T[] {
  const available = pending.comments.filter((c) => !c.outdated && !c.reply)
  return drafts.filter((d) => {
    const index = available.findIndex(
      (c) => c.path === d.path && c.line === d.line && c.body.trim() === d.body.trim()
    )
    if (index < 0) return true
    available.splice(index, 1)
    return false
  })
}

export interface GitHubReviewResult {
  url: string
  warning: string | null
}

export type GitHubPrAction = 'draft' | 'ready' | 'close' | 'reopen'

export interface GitHubReviewers {
  unavailable?: boolean
  requested: string[]
  decisions: { login: string; state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' }[]
}

export interface PullRequest {
  githubReviewers?: GitHubReviewers
  id: number
  adoPrId: number
  repo: string
  title: string
  description: string
  author: string
  status: string
  url: string
  sourceBranch: string
  targetBranch: string
  headCommit: string
  reviewedCommit: string | null
  reviewStatus: ReviewStatus
  postedComments: number
  unaddressedComments: number
  commentReplies: number
  isDraft: boolean
  approvals: number
  reviewerCount: number
  commentCount: number
  unresolvedCommentCount: number
  myVote: number
  updatedAt: string
}

// A reviewer on the Azure DevOps PR and their vote.
// Vote values: 10 approved, 5 approved with suggestions, 0 no vote,
// -5 waiting for author, -10 rejected.
export interface PrReviewer {
  id: string
  displayName: string
  vote: number
  isRequired: boolean
}

// Live Azure DevOps state for a PR, fetched on demand for the detail page.
export interface PrAdoDetails {
  status: string
  isDraft: boolean
  reviewers: PrReviewer[]
  myVote: number
  commentCount: number
}

export interface Finding {
  id: number
  reviewId: number
  anchorCommit?: string | null
  reviewQueued?: boolean
  publicId: string
  bucket: FindingBucket
  title: string
  description: string
  filePath: string | null
  line: number | null
  status: FindingStatus
  explanation: string | null
  comment: Comment | null
  model: string
  contributors: string[]
}

export function needsFindingLine(finding: Finding, head: string): boolean {
  return (
    !!finding.filePath &&
    (!finding.line || finding.anchorCommit !== head) &&
    finding.status === 'open' &&
    finding.comment?.status !== 'posted'
  )
}

export interface FindingLocation {
  id: number
  line: number | null
  error?: string
}

export interface CommentReply {
  author: string
  text: string
  date: string | null
}

export interface Comment {
  id: number
  findingId: number
  draftText: string
  status: CommentStatus
  postedAt: string | null
  /** Azure DevOps thread ID or GitHub root review comment ID. */
  threadId: number | null
  threadStatus: string | null
  replyCount: number
  replies: CommentReply[]
}

export interface Review {
  id: number
  prId: number
  model: string
  createdAt: string
  status: 'complete' | 'error'
  findings: Finding[]
}

export interface ReviewSkillSnapshot {
  id: string
  name: string
  description: string
  source: SkillSource
  version: string | null
  instructions: string
  instructionsOverridden: boolean
  filePatterns: string[]
  toolAllowlist: string[]
}

export interface ReviewRunSettings {
  followUp?: FollowUpSummary
  authorReplyDates?: Record<string, (string | null)[]>
  depth: ReviewDepth
  models: string[]
  skills: ReviewSkillSnapshot[]
}

// An immutable summary of one review pass: what it found and the exact model,
// skill configuration, and review options used at the time.
export interface ReviewSummary {
  id: number
  model: string
  createdAt: string
  reviewedCommit: string | null
  settings: ReviewRunSettings | null
  createdFindings: string[]
  contributedFindings: string[]
}

export function outstandingFindings(findings: Finding[]) {
  return findings.filter(
    (finding): finding is Finding & { comment: Comment & { threadId: number } } =>
      finding.status === 'open' &&
      finding.comment?.status === 'posted' &&
      finding.comment.threadId != null &&
      !threadIsTerminal(finding.comment.threadStatus)
  )
}

// Capture what the model actually saw, not when it finished. Replies can arrive
// during a review, and providers can give several replies the same timestamp.
export function authorReplyDates(
  author: string,
  threads: Pick<PostedComment, 'threadId' | 'replies'>[]
): Record<string, (string | null)[]> {
  const dates: Record<string, (string | null)[]> = {}
  const name = author.trim().toLowerCase()
  if (!name || name === 'unknown') return dates
  for (const { threadId, replies } of threads) {
    for (const reply of replies) {
      if (reply.author.trim().toLowerCase() === name) {
        ;(dates[threadId] ??= []).push(reply.date)
      }
    }
  }
  return dates
}

export function defaultReviewScope(
  pr: Pick<PullRequest, 'headCommit' | 'author'> | null,
  lastRun: ReviewSummary | undefined,
  findings: Finding[],
  myIdentity: string
): ReviewScope {
  if (!lastRun?.reviewedCommit || !pr?.headCommit) return 'full'
  if (lastRun.reviewedCommit !== pr.headCommit) return 'follow-up'
  if (pr.author.trim().toLowerCase() === myIdentity.trim().toLowerCase()) return 'full'
  const current = authorReplyDates(
    pr.author,
    outstandingFindings(findings).map((f) => f.comment)
  )
  const reviewed = lastRun.settings?.authorReplyDates
  for (const [id, dates] of Object.entries(current)) {
    if (!reviewed) {
      // Older runs only recorded SQLite's UTC completion time.
      const completed = Date.parse(
        lastRun.createdAt.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z')
      )
      if (dates.some((date) => !date || Date.parse(date) > completed)) return 'follow-up'
      continue
    }
    const seen = [...(reviewed[id] ?? [])]
    for (const date of dates) {
      const index = seen.indexOf(date)
      if (index < 0) return 'follow-up'
      seen.splice(index, 1)
    }
  }
  return 'full'
}

// A comment we posted, tracked at the PR level so its thread
// status and conversation survive re-reviews (which replace reviews/findings).
export interface PostedComment {
  id: number
  prId: number
  threadId: number
  findingPublicId: string | null
  findingTitle: string | null
  bucket: FindingBucket | null
  commentText: string
  postedAt: string | null
  threadStatus: string | null
  replyCount: number
  replies: CommentReply[]
  updatedAt: string | null
}

export interface CopilotModel {
  id: string
  name: string
  vendor: string
}

// The AI's verdict on whether a posted finding has been resolved.
export interface ResolutionAssessment {
  verdict: 'resolved' | 'unresolved' | 'unclear'
  explanation: string
}

export interface FollowUpSummary {
  base: string
  checks: (ResolutionAssessment & { publicId: string; title: string; threadId?: number })[]
}

export function verifiedFixes(run: ReviewSummary, findings: Finding[]): Finding[] {
  const checks = run.settings?.followUp?.checks ?? []
  return outstandingFindings(findings).filter(({ publicId, comment }) =>
    checks.some(
      (check) =>
        check.publicId === publicId &&
        check.verdict === 'resolved' &&
        (check.threadId == null || check.threadId === comment.threadId)
    )
  )
}

export function threadIsTerminal(status: string | null): boolean {
  return ['fixed', 'closed', 'wontfix', 'bydesign'].includes((status ?? '').toLowerCase())
}

export interface FindingThreadResolutionResult {
  resolved: boolean
  warning: string | null
}

// A single message in the per-PR chat conversation.
export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  source?: 'botspector' | 'opencode'
  findingId?: number
  findingPublicId?: string
}

export interface OpenCodeStatus {
  configured: boolean
  available: boolean
  executablePath: string | null
  version: string | null
  error: string | null
}

export interface OpenCodeChangedFile {
  path: string
  additions: number
  deletions: number
}

export interface OpenCodeHandoff {
  findingId: number | null
  findingPublicId: string | null
  sessionId: string
  worktreePath: string
  branchName: string
  baseCommit: string
  lastPushedCommit: string | null
  changedFiles: OpenCodeChangedFile[]
  fixAssessment: (ResolutionAssessment & { checkedAt: string }) | null
  prAssessment: (ResolutionAssessment & { checkedAt: string; checkedCommit: string }) | null
  createdAt: string
  lastSyncedAt: string | null
}

export interface OpenCodeSyncResult {
  handoff: OpenCodeHandoff
  importedMessages: number
  inProgress: boolean
}

export interface OpenCodeCommitPreview {
  targetBranch: string
  files: string[]
  hasUncommittedChanges: boolean
  commitsAhead: number
  suggestedMessage: string
  snapshotId: string
}

export interface OpenCodeCommitResult {
  targetBranch: string
  commit: string
  createdCommit: boolean
}

// A named prompt profile that shapes the reviewer for a particular focus (e.g.
// general code review, UI review). Skills are identified by a stable slug and
// swapped in as the reviewer's system-prompt instructions. They may also
// declare file patterns to focus on and an MCP tool-name allowlist.
//
// Skills come from two sources: 'builtin' (shipped with the app) and 'user'
// (imported from an on-disk SKILL.md folder, Anthropic-style).
export type SkillSource = 'builtin' | 'user'

export interface Skill {
  id: string
  name: string
  description: string
  instructions: string
  filePatterns?: string[]
  toolAllowlist?: string[]
  source: SkillSource
  // For imported skills: where the SKILL.md folder lives and its declared
  // version (from frontmatter), for display and update purposes.
  path?: string
  version?: string
  isBuiltIn: boolean
}

// The current effective instructions for a specific skill: what the reviewer
// will use, whether that's the built-in default or a user override, and the
// original default so the UI can offer a "reset" action.
export interface SkillInstructions {
  skillId: string
  instructions: string
  isDefault: boolean
  defaultInstructions: string
}

// A comment (by any author, incl. human reviewers) on an Azure DevOps PR thread.
export interface PrComment {
  author: string
  content: string
  date: string | null
}

// Azure uses numeric thread IDs. GitHub has separate ID spaces for PR comments,
// review summaries and inline review comments.
export type PrThreadId = number | `inline:${number}` | `general:${number}` | `review:${number}`

export interface PrCommentThread {
  id: PrThreadId
  githubReview?: {
    state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED'
    threadIds: PrThreadId[]
  }
  outdated?: boolean
  leftSide?: boolean
  status: string | null
  filePath: string | null
  line: number | null
  comments: PrComment[]
}

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'gap'
  text: string
  oldLine: number | null
  newLine: number | null
}

// A file change pinned from the Files tab to be attached to the next chat message.
export interface PinnedFileChange {
  kind: 'change'
  path: string
  nonce: number
}

// A finding pinned from the Review tab to be attached to the next chat message.
export interface PinnedFinding {
  kind: 'finding'
  findingId: number
  publicId: string
  title: string
  filePath: string | null
  line: number | null
  nonce: number
}

// Whatever the user has pinned to the chat composer next. Only one at a time.
export type PinnedChange = PinnedFileChange | PinnedFinding

export interface CodeSnippet {
  filePath: string
  targetLine: number | null
  lines: DiffLine[]
  isDiff: boolean
}

export interface ChangedFile {
  path: string
  changeType: string
  previousPath?: string
  diff?: FileDiff
}

export interface FileDiff {
  path: string
  /** GitHub anchors comments on removed files to the base version. */
  leftSide?: boolean
  unavailable?: string
  lines: DiffLine[]
  added: number
  removed: number
}

export interface DeviceCodeInfo {
  userCode: string
  verificationUri: string
  expiresIn: number
  interval: number
}

// Discriminated result type for IPC calls that can fail gracefully.
export type IpcResult<T> = { ok: true; data: T } | { ok: false; error: string }

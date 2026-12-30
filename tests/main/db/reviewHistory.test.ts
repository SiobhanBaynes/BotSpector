import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReviewRunSettings } from '../../../src/shared/types'
import { authorReplyDates, defaultReviewScope } from '../../../src/shared/types'
import { runMigrations } from '../../../src/main/db/migrations'

const state = vi.hoisted(() => ({ database: null as Database.Database | null }))

vi.mock('../../../src/main/db/db', () => ({
  getDb: (): Database.Database => {
    if (!state.database) throw new Error('Test database is not ready')
    return state.database
  }
}))

import {
  applyContributions,
  createReview,
  findingSourceCommit,
  markCommentPosted,
  markReviewDraftsPosted,
  updateCommentThreadState,
  getPullRequest,
  recomputeReviewStatus,
  recomputeAllReviewStatuses,
  setFindingLine,
  setFindingStatus,
  setReviewQueued,
  validateReviewDrafts,
  upsertComment,
  setReviewStatus,
  updatePullRequestHeadCommit,
  getReviewForPr,
  listReviewSummaries,
  type NewFinding
} from '../../../src/main/db/repo'

function finding(publicId: string, title = publicId): NewFinding {
  return {
    publicId,
    bucket: 'Medium',
    title,
    description: `${title} description`,
    filePath: 'src/example.ts',
    line: 12
  }
}

function settings(overrides: Partial<ReviewRunSettings> = {}): ReviewRunSettings {
  return {
    depth: 'quick',
    models: ['gpt-reviewer'],
    skills: [
      {
        id: 'general',
        name: 'General review',
        description: 'Broad code review',
        source: 'builtin',
        version: null,
        instructions: 'Review carefully.',
        instructionsOverridden: false,
        filePatterns: [],
        toolAllowlist: []
      }
    ],
    ...overrides
  }
}

describe('review history persistence', () => {
  let database: Database.Database
  let prId: number

  beforeEach(() => {
    database = new Database(':memory:')
    database.pragma('foreign_keys = ON')
    state.database = database
    runMigrations(database)
    prId = Number(
      database
        .prepare(
          `INSERT INTO pull_requests (ado_pr_id, repo, title, author, status, url)
           VALUES (101, 'BotSpector', 'Test PR', 'Reviewer', 'active', 'https://example.test/pr/101')`
        )
        .run().lastInsertRowid
    )
  })

  afterEach(() => {
    database.close()
    state.database = null
  })

  it('keeps a verified fix open until its conversation closes, and follows reopening', () => {
    updatePullRequestHeadCommit(prId, 'head')
    createReview(prId, 'model', [finding('F-001')], '', 'head')
    const { id } = getReviewForPr(prId)!.findings[0]
    expect(recomputeReviewStatus(prId)).toBe('review_pending')
    upsertComment(id, 'Please check this')
    markCommentPosted(id, 123)
    expect(recomputeReviewStatus(prId)).toBe('in_progress')
    expect(() => setFindingStatus(id, 'dismissed')).toThrow('already posted')
    expect(() => setFindingStatus(id, 'resolved')).toThrow('already posted')
    createReview(prId, 'model', [], '', 'head', {
      settings: settings({
        followUp: {
          base: 'old',
          checks: [
            {
              publicId: 'F-001',
              threadId: 123,
              title: 'Issue',
              verdict: 'resolved',
              explanation: 'Fixed'
            }
          ]
        }
      }),
      contributedFindings: []
    })
    recomputeAllReviewStatuses()
    expect(getReviewForPr(prId)?.findings[0]).toMatchObject({
      status: 'open',
      comment: { status: 'posted' }
    })
    expect(getPullRequest(prId)?.reviewStatus).toBe('in_progress')
    updatePullRequestHeadCommit(prId, 'newer')
    updateCommentThreadState(id, 'fixed', 0)
    expect(getReviewForPr(prId)?.findings[0].status).toBe('resolved')
    expect(getPullRequest(prId)).toMatchObject({ reviewStatus: 'reviewed', reviewedCommit: 'head' })
    updateCommentThreadState(id, 'active', 1)
    expect(getReviewForPr(prId)?.findings[0].status).toBe('open')
    expect(getPullRequest(prId)?.reviewStatus).toBe('in_progress')
  })

  it('unqueues resolved drafts and allows them to be reopened', () => {
    updatePullRequestHeadCommit(prId, 'head')
    createReview(prId, 'model', [finding('F-001')], '', 'head')
    const { id } = getReviewForPr(prId)!.findings[0]
    upsertComment(id, 'Draft')
    setReviewQueued(prId, [id], true)
    setFindingStatus(id, 'resolved')
    expect(getReviewForPr(prId)?.findings[0]).toMatchObject({
      status: 'resolved',
      reviewQueued: false
    })
    expect(() => setReviewQueued(prId, [id], true)).toThrow('changed')
    setFindingStatus(id, 'open')
    expect(getReviewForPr(prId)?.findings[0]).toMatchObject({
      status: 'open',
      comment: { draftText: 'Draft' }
    })
  })

  it('checks the confirmed drafts and preserves only submitted comments before thread lookup', () => {
    createReview(prId, 'model', [finding('F-001'), finding('F-002')], '', 'head')
    const [first, second] = getReviewForPr(prId)!.findings
    upsertComment(first.id, 'First')
    upsertComment(second.id, 'Second')
    const draft = { findingId: first.id, path: 'src/example.ts', line: 12, body: 'First' }
    expect(() => validateReviewDrafts(prId, 'head', [draft, draft])).toThrow('changed')
    expect(() => validateReviewDrafts(prId, 'head', [{ ...draft, body: 'Edited' }])).toThrow(
      'changed'
    )
    expect(() => validateReviewDrafts(prId + 1, 'head', [draft])).toThrow('changed')
    expect(() => validateReviewDrafts(prId, 'new', [draft])).toThrow('older commit')
    expect(validateReviewDrafts(prId, 'head', [draft])).toHaveLength(1)
    markReviewDraftsPosted([draft])
    expect(() => validateReviewDrafts(prId, 'head', [draft])).toThrow('changed')
    expect(getReviewForPr(prId)?.findings.map((f) => f.comment?.status)).toEqual([
      'posted',
      'draft'
    ])
  })

  it('keeps queued drafts across a new head and re-review until removed, dismissed or posted', () => {
    updatePullRequestHeadCommit(prId, 'first')
    createReview(prId, 'model', [finding('F-001'), finding('F-002'), finding('F-003')], '', 'first')
    const ids = getReviewForPr(prId)!.findings.map((f) => f.id)
    for (const id of ids) upsertComment(id, `Draft ${id}`)
    setReviewQueued(prId, ids, true)
    updatePullRequestHeadCommit(prId, 'next')
    createReview(prId, 'model', [], '', 'next')
    const saved = getReviewForPr(prId)!.findings
    expect(saved.map((f) => f.reviewQueued)).toEqual([true, true, true])
    expect(saved[0].comment?.draftText).toBe(`Draft ${ids[0]}`)
    setReviewQueued(prId, [ids[0]], false)
    setFindingStatus(ids[1], 'dismissed')
    setFindingLine(ids[2], 'next', 15)
    markReviewDraftsPosted([
      { findingId: ids[2], path: 'src/example.ts', line: 15, body: `Draft ${ids[2]}` }
    ])
    expect(getReviewForPr(prId)!.findings.map((f) => f.reviewQueued)).toEqual([false, false, false])
  })

  it('rejects invalid queue changes without partly selecting the drafts', () => {
    updatePullRequestHeadCommit(prId, 'head')
    createReview(prId, 'model', [finding('F-001'), finding('F-002')], '', 'head')
    const ids = getReviewForPr(prId)!.findings.map((f) => f.id)
    upsertComment(ids[0], 'Saved')
    expect(() => setReviewQueued(prId, ids, true)).toThrow('changed')
    expect(() => setReviewQueued(prId + 1, [ids[0]], true)).toThrow('changed')
    expect(getReviewForPr(prId)!.findings[0].reviewQueued).toBe(false)
  })

  it('anchors only missing lines at the current commit and preserves the saved draft', () => {
    updatePullRequestHeadCommit(prId, 'head')
    createReview(
      prId,
      'model',
      ['F-001', 'F-002', 'F-003'].map((id) => ({ ...finding(id), line: null })),
      '',
      'head'
    )
    const [first, second, third] = getReviewForPr(prId)!.findings
    upsertComment(first.id, 'Keep this')
    setFindingLine(first.id, 'head', 17)
    expect(getReviewForPr(prId)?.findings[0]).toMatchObject({
      line: 17,
      comment: { draftText: 'Keep this' }
    })
    expect(() => setFindingLine(first.id, 'head', 18)).toThrow('changed')
    upsertComment(second.id, 'Already posted')
    markCommentPosted(second.id, 123)
    expect(() => setFindingLine(second.id, 'head', 17)).toThrow('changed')
    updatePullRequestHeadCommit(prId, 'new')
    expect(() => setFindingLine(third.id, 'head', 17)).toThrow('changed')
  })

  it.each([null, 12])(
    'relocates a retained draft from line %s after another model reviews a newer commit',
    (oldLine) => {
      createReview(prId, 'first', [{ ...finding('F-001'), line: oldLine }], '', 'old')
      const { id } = getReviewForPr(prId)!.findings[0]
      upsertComment(id, 'Keep my draft')
      updatePullRequestHeadCommit(prId, 'latest')
      createReview(prId, 'second', [], '', 'latest')
      expect(getReviewForPr(prId)?.findings[0].anchorCommit).toBe('old')
      setFindingLine(id, 'latest', 42)
      expect(findingSourceCommit(id)).toBe('old')
      const drafts = [{ findingId: id, path: 'src/example.ts', line: 42, body: 'Keep my draft' }]
      expect(validateReviewDrafts(prId, 'latest', drafts)).toMatchObject([
        { anchorCommit: 'latest', line: 42, comment: { status: 'draft' } }
      ])
      markCommentPosted(id, 77)
      updatePullRequestHeadCommit(prId, 'next')
      expect(() => setFindingLine(id, 'next', 50)).toThrow('changed')
    }
  )

  it('keeps the original finding anchor when signing off or reviewing a newer commit', () => {
    createReview(prId, 'model', [finding('F-001')], '', 'first')
    const id = getReviewForPr(prId)!.findings[0].id
    updatePullRequestHeadCommit(prId, 'second')
    setReviewStatus(prId, 'reviewed')
    expect(findingSourceCommit(id)).toBe('first')
    upsertComment(id, 'Please check this change')
    markCommentPosted(id, 77)
    createReview(prId, 'model', [], '', 'second')
    expect(findingSourceCommit(id)).toBe('first')
  })

  it('stores the exact settings and findings for a completed pass', () => {
    const snapshot = settings({
      depth: 'intensive',
      models: ['gpt-reviewer', 'claude-reviewer'],
      skills: [
        {
          id: 'security',
          name: 'Security review',
          description: 'Security focus',
          source: 'user',
          version: '2.1',
          instructions: 'Use these customized instructions.',
          instructionsOverridden: true,
          filePatterns: ['**/*.ts'],
          toolAllowlist: ['repo_file']
        }
      ]
    })

    createReview(prId, 'gpt-reviewer', [finding('F-001')], '{}', 'abc123', {
      settings: snapshot,
      contributedFindings: ['F-099']
    })

    expect(listReviewSummaries(prId)).toEqual([
      expect.objectContaining({
        model: 'gpt-reviewer',
        reviewedCommit: 'abc123',
        settings: snapshot,
        createdFindings: ['F-001'],
        contributedFindings: ['F-099']
      })
    ])
  })

  it('retains drafts, triage and original anchors when the same model follows up', () => {
    createReview(prId, 'model', [finding('F-001'), finding('F-002')], '{}', 'first', {
      settings: settings(),
      contributedFindings: []
    })
    const [first, second] = getReviewForPr(prId)!.findings
    upsertComment(first.id, 'Unposted draft')
    setFindingStatus(second.id, 'dismissed')
    updatePullRequestHeadCommit(prId, 'second')
    setReviewStatus(prId, 'reviewed')
    const followUp = {
      base: 'first',
      checks: [
        { publicId: 'F-003', title: 'Check', verdict: 'resolved' as const, explanation: 'Fixed' }
      ]
    }
    createReview(prId, 'model', [finding('F-001', 'New issue')], '{}', 'second', {
      settings: settings({ followUp }),
      contributedFindings: []
    })
    expect(getReviewForPr(prId)?.findings).toMatchObject([
      { id: first.id, anchorCommit: 'first', comment: { draftText: 'Unposted draft' } },
      { id: second.id, status: 'dismissed' },
      { publicId: 'F-003', title: 'New issue', anchorCommit: 'second' }
    ])
    expect(listReviewSummaries(prId)).toMatchObject([
      { settings: { followUp }, createdFindings: ['F-003'] },
      { reviewedCommit: 'first' }
    ])
  })

  it('defaults to a follow-up once per new author reply, even on the same commit', () => {
    const pr = { author: 'PR Author', headCommit: 'head' }
    createReview(prId, 'model', [finding('F-001')], '', 'head', {
      settings: settings({ authorReplyDates: {} }),
      contributedFindings: []
    })
    const { id } = getReviewForPr(prId)!.findings[0]
    upsertComment(id, 'Question')
    markCommentPosted(id, 42)
    const scope = (me = 'Reviewer') =>
      defaultReviewScope(pr, listReviewSummaries(prId)[0], getReviewForPr(prId)!.findings, me)
    const reply = { author: 'pr author', date: '2026-12-29T12:00:00Z', text: 'Fixed' }
    updateCommentThreadState(id, 'active', 1, [{ ...reply, author: 'Reviewer' }])
    expect(scope()).toBe('full')
    updateCommentThreadState(id, 'active', 1, [reply])
    expect(scope()).toBe('follow-up')
    expect(scope('PR Author')).toBe('full')
    const seen = authorReplyDates(pr.author, [{ threadId: 42, replies: [reply] }])
    createReview(prId, 'model', [], '', 'head', {
      settings: settings({ authorReplyDates: seen, followUp: { base: 'head', checks: [] } }),
      contributedFindings: []
    })
    expect(scope()).toBe('full')
    updateCommentThreadState(id, 'active', 2, [reply, { ...reply, text: 'Also added a test' }])
    expect(scope()).toBe('follow-up')
    updateCommentThreadState(id, 'fixed', 2, [reply, reply])
    expect(scope()).toBe('full')
    pr.headCommit = 'new'
    expect(scope()).toBe('follow-up')
  })

  it('compares replies against UTC review time for runs saved before reply tracking', () => {
    const pr = { author: 'Author', headCommit: 'head' }
    createReview(prId, 'model', [finding('F-001')], '', 'head', {
      settings: settings(),
      contributedFindings: []
    })
    const { id } = getReviewForPr(prId)!.findings[0]
    upsertComment(id, 'Question')
    markCommentPosted(id, 42)
    updateCommentThreadState(id, 'active', 1, [
      { author: 'Author', date: '2026-12-29T13:00:00+01:00', text: 'Answer' }
    ])
    const findings = getReviewForPr(prId)!.findings
    const [run] = listReviewSummaries(prId)
    const scope = (createdAt: string) =>
      defaultReviewScope(pr, { ...run, createdAt }, findings, 'Reviewer')
    expect(scope('2026-12-29 11:59:59')).toBe('follow-up')
    expect(scope('2026-12-29 12:00:01')).toBe('full')
  })

  it('keeps reruns of the same model as separate history entries', () => {
    createReview(prId, 'gpt-reviewer', [finding('F-001')], '{}', 'first', {
      settings: settings(),
      contributedFindings: []
    })
    createReview(prId, 'gpt-reviewer', [finding('F-002')], '{}', 'second', {
      settings: settings({ depth: 'intensive' }),
      contributedFindings: ['F-010']
    })

    const history = listReviewSummaries(prId)
    expect(history).toHaveLength(2)
    expect(history.map((run) => run.reviewedCommit)).toEqual(['second', 'first'])
    expect(history.map((run) => run.settings?.depth)).toEqual(['intensive', 'quick'])
    expect(history.map((run) => run.createdFindings)).toEqual([['F-002'], ['F-001']])
  })

  it('records the actual public ID when a requested ID is already in use', () => {
    createReview(prId, 'first-model', [finding('F-001')], '{}', 'first', {
      settings: settings({ models: ['first-model'] }),
      contributedFindings: []
    })
    createReview(prId, 'second-model', [finding('F-001')], '{}', 'second', {
      settings: settings({ models: ['second-model'] }),
      contributedFindings: []
    })

    const secondRun = listReviewSummaries(prId)[0]
    expect(secondRun.model).toBe('second-model')
    expect(secondRun.createdFindings).toEqual(['F-002'])
  })

  it('persists contributions and returns only valid contributor names', () => {
    createReview(prId, 'gpt-reviewer', [finding('F-001')], '{}', 'abc123', {
      settings: settings(),
      contributedFindings: []
    })
    database
      .prepare('UPDATE findings SET contributors = \'["existing-model", 42]\' WHERE public_id = ?')
      .run('F-001')

    applyContributions(prId, 'claude-reviewer', [
      { publicId: 'F-001', note: 'Confirmed independently.' }
    ])

    expect(getReviewForPr(prId)?.findings[0]).toMatchObject({
      contributors: ['existing-model', 'claude-reviewer'],
      description:
        'F-001 description\n\n[claude-reviewer also flagged this: Confirmed independently.]'
    })
  })

  it('stores a detached snapshot rather than a mutable settings reference', () => {
    const snapshot = settings()
    createReview(prId, 'gpt-reviewer', [], '{}', 'abc123', {
      settings: snapshot,
      contributedFindings: []
    })

    snapshot.depth = 'intensive'
    snapshot.models.push('later-model')
    snapshot.skills[0].instructions = 'Changed later.'

    expect(listReviewSummaries(prId)[0].settings).toEqual(settings())
  })

  it('returns safe fallbacks for malformed stored JSON', () => {
    database
      .prepare(
        `INSERT INTO review_runs
          (pr_id, model, settings_json, created_findings, contributed_findings)
         VALUES (?, 'broken-model', '{}', '{bad', 'not-an-array')`
      )
      .run(prId)

    expect(listReviewSummaries(prId)[0]).toEqual(
      expect.objectContaining({
        settings: null,
        createdFindings: [],
        contributedFindings: []
      })
    )
  })

  it('only returns history for the requested pull request', () => {
    const otherPrId = Number(
      database
        .prepare(
          `INSERT INTO pull_requests (ado_pr_id, repo, title, author, status, url)
           VALUES (102, 'BotSpector', 'Other PR', 'Reviewer', 'active', 'https://example.test/pr/102')`
        )
        .run().lastInsertRowid
    )
    createReview(prId, 'first-model', [], '{}', 'first', {
      settings: settings({ models: ['first-model'] }),
      contributedFindings: []
    })
    createReview(otherPrId, 'second-model', [], '{}', 'second', {
      settings: settings({ models: ['second-model'] }),
      contributedFindings: []
    })

    expect(listReviewSummaries(prId).map((run) => run.model)).toEqual(['first-model'])
  })
})

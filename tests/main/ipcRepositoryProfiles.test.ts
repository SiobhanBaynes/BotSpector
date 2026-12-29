import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ipcMain } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { IPC } from '../../src/shared/ipc'
import type {
  Finding,
  IpcResult,
  RepositoryProfile,
  RepositoryProfileInput,
  Settings
} from '../../src/shared/types'

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] }
}))
vi.mock('../../src/main/db/repo', () => ({
  getCurrentRepositoryProfile: vi.fn(),
  withPullRequestProfile: vi.fn(),
  getPullRequest: vi.fn(),
  getReviewForPr: vi.fn(),
  getOpenCodeHandoffForFinding: vi.fn(),
  updateCommentThreadState: vi.fn(),
  updatePostedCommentThreadState: vi.fn(),
  listReviewSummaries: vi.fn(),
  getPostedCommentsForPr: vi.fn(),
  listPostedComments: vi.fn(),
  setReviewStatus: vi.fn(),
  updatePullRequestSummary: vi.fn(),
  updatePullRequestHeadCommit: vi.fn(),
  createReview: vi.fn(),
  applyContributions: vi.fn(),
  recomputeReviewStatus: vi.fn(),
  getFinding: vi.fn(),
  setFindingLine: vi.fn(),
  listRepositoryProfiles: vi.fn(),
  saveRepositoryProfile: vi.fn(),
  getActiveRepositoryProfile: vi.fn(),
  getSetting: vi.fn()
}))
vi.mock('../../src/main/secrets', () => ({
  secrets: {
    migrateLegacyAdoPat: vi.fn(),
    assertSecureStorageAvailable: vi.fn(),
    getAdoPat: vi.fn(),
    getGitHubPat: vi.fn(),
    setAdoPat: vi.fn()
  }
}))
vi.mock('../../src/main/copilot/auth', () => ({ isSignedIn: vi.fn() }))
vi.mock('../../src/main/copilot/client', () => ({ complete: vi.fn() }))
vi.mock('../../src/main/mcp/adoClient', () => ({ disconnect: vi.fn() }))
vi.mock('../../src/main/mcp/adoService', () => ({
  fetchPullRequestDiffRange: vi.fn(),
  fetchChangedFiles: vi.fn(),
  fetchFileContentRest: vi.fn(),
  fetchPullRequestHeadCommit: vi.fn(),
  fetchPullRequestThreads: vi.fn(),
  setPullRequestThreadStatus: vi.fn()
}))
vi.mock('../../src/main/agent/reviewer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/agent/reviewer')>()),
  locateFindingLine: vi.fn(),
  assessFindingResolution: vi.fn(),
  reviewPullRequest: vi.fn()
}))
vi.mock('../../src/main/agent/skills', () => ({
  GENERAL_SKILL_ID: 'general',
  getSkill: () => ({ id: 'general', instructions: 'Review changes' }),
  skillOverrideSettingKey: () => ''
}))
vi.mock('../../src/main/agent/skillStore', () => ({}))
vi.mock('../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))
vi.mock('../../src/main/opencode', () => ({ containsInternalFindingNumber: vi.fn() }))

import { complete } from '../../src/main/copilot/client'
import * as repo from '../../src/main/db/repo'
import {
  locateFindingLine,
  assessFindingResolution,
  reviewPullRequest
} from '../../src/main/agent/reviewer'
import { secrets } from '../../src/main/secrets'
import { disconnect } from '../../src/main/mcp/adoClient'
import * as ado from '../../src/main/mcp/adoService'
import { registerIpcHandlers } from '../../src/main/ipc'

const source: RepositoryProfile = {
  provider: 'azure',
  id: 'source',
  nickname: 'Web',
  adoOrg: 'contoso',
  adoProject: 'BotSpector',
  adoRepo: 'web',
  myIdentity: 'Reviewer',
  localCheckoutPath: ''
}
const destination: RepositoryProfile = {
  ...source,
  id: 'destination',
  nickname: 'API',
  adoRepo: 'api'
}
const input: RepositoryProfileInput = {
  nickname: destination.nickname,
  adoOrg: destination.adoOrg,
  adoProject: destination.adoProject,
  adoRepo: destination.adoRepo,
  myIdentity: destination.myIdentity
}

async function saveProfile(
  changes: Partial<RepositoryProfileInput>,
  profileId: string | null = null
): Promise<IpcResult<Settings>> {
  const handler = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([channel]) => channel === IPC.repositoryProfileSave)?.[1]
  if (!handler) throw new Error('Repository profile save handler was not registered')
  return handler({} as IpcMainInvokeEvent, profileId, { ...input, ...changes })
}

describe('automatic finding locations', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('checks missing and retained findings against one PR snapshot without retrying file-wide issues', async () => {
    vi.resetAllMocks()
    vi.mocked(repo.listRepositoryProfiles).mockReturnValue([])
    vi.mocked(repo.withPullRequestProfile).mockImplementation((_id, run) => run())
    vi.mocked(repo.getCurrentRepositoryProfile).mockReturnValue({ ...source, provider: 'github' })
    vi.mocked(repo.getSetting).mockReturnValue('test-model')
    vi.mocked(secrets.getGitHubPat).mockReturnValue('test')
    vi.mocked(repo.getPullRequest, { partial: true }).mockReturnValue({
      id: 1,
      adoPrId: 6,
      headCommit: 'head',
      status: 'active'
    })
    const base: Finding = {
      id: 1,
      reviewId: 2,
      publicId: 'F-001',
      anchorCommit: 'old',
      filePath: 'a.ts',
      line: null,
      bucket: 'Low',
      title: 'Test',
      description: 'Test',
      status: 'open',
      comment: null,
      model: 'other',
      contributors: [],
      explanation: null
    }
    const findings: Finding[] = [
      base,
      { ...base, id: 2, anchorCommit: 'head' },
      { ...base, id: 3, line: 1, anchorCommit: 'head' },
      { ...base, id: 4, status: 'dismissed' },
      { ...base, id: 5, status: 'resolved' },
      { ...base, id: 6, filePath: null }
    ]
    vi.mocked(repo.getReviewForPr, { partial: true }).mockReturnValue({ findings })
    vi.mocked(repo.getFinding).mockImplementation((id) => findings.find((f) => f.id === id) ?? null)
    const request = vi.fn<typeof fetch>(async (url) =>
      String(url).includes('/files?')
        ? Response.json([
            {
              filename: 'a.ts',
              status: 'added',
              additions: 1,
              deletions: 0,
              patch: '@@ -0,0 +1 @@\n+hello'
            }
          ])
        : Response.json({
            title: 'Test',
            head: { sha: 'head' },
            base: { sha: 'base' },
            changed_files: 1
          })
    )
    vi.stubGlobal('fetch', request)
    vi.mocked(locateFindingLine).mockImplementation(async (f) => (f === base ? 1 : null))
    registerIpcHandlers()
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === IPC.prLocateFindingLines)?.[1]
    if (!handler) throw new Error('Missing PR location handler')
    const check = () => handler({} as IpcMainInvokeEvent, 1, 'head')
    expect(await check()).toMatchObject({
      ok: true,
      data: expect.arrayContaining([
        { id: 1, line: 1 },
        { id: 2, line: null }
      ])
    })
    expect(await check()).toEqual({ ok: true, data: [] })
    expect(repo.setFindingLine).toHaveBeenCalledExactlyOnceWith(1, 'head', 1)
    expect(locateFindingLine).toHaveBeenCalledTimes(2)
    expect(request).toHaveBeenCalledTimes(3)
  })
})

describe('follow-up reviews', () => {
  afterEach(() => vi.unstubAllGlobals())
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(repo.listRepositoryProfiles).mockReturnValue([])
    vi.mocked(repo.withPullRequestProfile).mockImplementation((_id, run) => run())
    vi.mocked(repo.getCurrentRepositoryProfile).mockReturnValue({ ...source, provider: 'github' })
    vi.mocked(secrets.getGitHubPat).mockReturnValue('test')
    vi.mocked(repo.getPullRequest, { partial: true }).mockReturnValue({
      id: 1,
      adoPrId: 6,
      status: 'active',
      author: 'Author',
      headCommit: 'head',
      reviewedCommit: 'head'
    })
    vi.mocked(repo.listReviewSummaries).mockReturnValue([
      {
        id: 1,
        model: 'one',
        reviewedCommit: 'previous',
        createdAt: '',
        settings: null,
        createdFindings: [],
        contributedFindings: []
      }
    ])
    vi.mocked(repo.getPostedCommentsForPr).mockReturnValue([])
    vi.mocked(repo.getSetting).mockReturnValue('')
    vi.mocked(repo.listPostedComments).mockReturnValue([])
    const findings: Finding[] = ['active', 'fixed'].map((threadStatus, i) => ({
      id: i + 1,
      publicId: `F-${i + 1}`,
      reviewId: 1,
      model: 'one',
      title: 'Issue',
      description: 'Issue',
      bucket: 'High',
      status: threadStatus === 'fixed' ? 'resolved' : 'open',
      filePath: 'a.ts',
      line: 1,
      contributors: [],
      explanation: null,
      comment: {
        id: i + 1,
        findingId: i + 1,
        status: 'posted',
        threadId: i + 1,
        threadStatus,
        draftText: 'Fix this',
        replies: [],
        replyCount: 0,
        postedAt: null
      }
    }))
    vi.mocked(repo.getReviewForPr, { partial: true }).mockReturnValue({ findings })
  })

  it('drafts a separate reply from the reviewed changes, live conversation and skill guidance', async () => {
    vi.mocked(repo.getCurrentRepositoryProfile).mockReturnValue(source)
    const [run] = repo.listReviewSummaries(1)
    vi.mocked(repo.listReviewSummaries).mockReturnValue([
      {
        ...run,
        reviewedCommit: 'head',
        settings: {
          depth: 'quick',
          models: ['reviewer'],
          skills: [],
          followUp: {
            base: 'previous',
            checks: [
              {
                publicId: 'F-1',
                title: 'Issue',
                threadId: 1,
                verdict: 'unclear',
                explanation: 'Rollback not shown'
              }
            ]
          }
        }
      }
    ])
    vi.mocked(repo.getSetting).mockReturnValue('Ask a question in plain English')
    vi.mocked(repo.getPostedCommentsForPr).mockReturnValue([{ findingId: 1, threadId: 1 }])
    vi.mocked(ado.fetchPullRequestThreads).mockResolvedValue([
      {
        id: 1,
        status: 'active',
        commentCount: 2,
        replies: [{ author: 'Author', text: 'Moved into a callback', date: null }]
      }
    ])
    vi.mocked(ado.fetchPullRequestDiffRange).mockResolvedValue({ base: 'base', head: 'head' })
    vi.mocked(ado.fetchChangedFiles).mockResolvedValue([{ path: '/a.ts', changeType: 'edit' }])
    vi.mocked(ado.fetchFileContentRest).mockImplementation(async (path, version) =>
      path === 'db.ts'
        ? 'function save(callback) { return db.transaction(callback)() }'
        : version.commit === 'head'
          ? 'save(callback)'
          : 'save()'
    )
    const content = 'Thanks, running the callback inside the transaction covers the rollback.'
    vi.mocked(complete)
      .mockResolvedValueOnce({
        content: 'Does the save roll back if the callback throws?',
        toolCalls: []
      })
      .mockResolvedValueOnce({
        content: null,
        toolCalls: [
          { id: 'read', name: 'read_file', arguments: '{"path":"db.ts","search":"function save"}' }
        ]
      })
      .mockResolvedValueOnce({ content, toolCalls: [] })
    registerIpcHandlers()
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === IPC.prDraftFollowUpReply)![1]
    const draft = (id: number) => handler({} as IpcMainInvokeEvent, 1, id, 1)
    expect(await draft(99)).toMatchObject({ ok: false })
    vi.mocked(ado.fetchPullRequestDiffRange).mockResolvedValueOnce({ base: 'base', head: 'new' })
    expect(await draft(run.id)).toMatchObject({
      ok: false,
      error: expect.stringContaining('follow-up review')
    })
    expect(repo.updatePullRequestHeadCommit).toHaveBeenCalledWith(1, 'new')
    expect(complete).not.toHaveBeenCalled()
    expect(await draft(run.id)).toEqual({ ok: true, data: content })
    expect(ado.fetchFileContentRest).toHaveBeenCalledWith('db.ts', { commit: 'head' })
    expect(vi.mocked(complete).mock.calls[2][0].messages.at(-1)).toMatchObject({
      role: 'tool',
      content: expect.stringContaining('db.transaction(callback)')
    })
    const [{ model, messages }] = vi.mocked(complete).mock.calls[0]
    expect(model).toBe('reviewer')
    expect(messages[0].content).toContain('Ask a question in plain English')
    expect(JSON.parse(String(messages[1].content))).toMatchObject({
      original: 'Fix this',
      commit: 'head',
      replies: [{ text: 'Moved into a callback' }],
      changes: expect.stringContaining('+save(callback)'),
      assessment: { verdict: 'unclear' }
    })
    expect(ado.setPullRequestThreadStatus).not.toHaveBeenCalled()
  })

  it('only resolves confirmed fixes and stops if the head moves during a batch', async () => {
    vi.mocked(repo.getCurrentRepositoryProfile).mockReturnValue(source)
    const findings = repo.getReviewForPr(1)!.findings
    findings[1].comment!.threadStatus = 'active'
    findings[1].status = 'open'
    const [run] = repo.listReviewSummaries(1)
    const checks = findings.map((f) => ({
      publicId: f.publicId,
      title: f.title,
      threadId: f.comment!.threadId!,
      verdict: 'resolved' as const,
      explanation: 'Fixed'
    }))
    vi.mocked(repo.listReviewSummaries).mockReturnValue([
      {
        ...run,
        reviewedCommit: 'head',
        settings: {
          models: ['one'],
          depth: 'quick',
          skills: [],
          followUp: { base: 'previous', checks }
        }
      }
    ])
    vi.mocked(repo.getPostedCommentsForPr).mockReturnValue(
      findings.map((f) => ({ findingId: f.id, threadId: f.comment!.threadId! }))
    )
    vi.mocked(ado.fetchPullRequestThreads).mockResolvedValue(
      findings.map((f) => ({
        id: f.comment!.threadId!,
        status: 'active',
        commentCount: 1,
        replies: []
      }))
    )
    vi.mocked(ado.fetchPullRequestHeadCommit)
      .mockResolvedValueOnce('head')
      .mockResolvedValueOnce('new')
    registerIpcHandlers()
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === IPC.prResolveVerified)![1]
    const resolve = (ids: number[]) => handler({} as IpcMainInvokeEvent, 1, run.id, ids)
    checks[1].threadId = 99
    expect(await resolve([1, 2])).toMatchObject({ ok: false })
    expect(ado.setPullRequestThreadStatus).not.toHaveBeenCalled()
    checks[1].threadId = 2
    expect(await resolve([1, 2])).toMatchObject({
      ok: false,
      error: expect.stringContaining('commit')
    })
    expect(ado.setPullRequestThreadStatus).toHaveBeenCalledExactlyOnceWith(6, 1, 'fixed')
    expect(repo.updatePostedCommentThreadState).toHaveBeenCalledWith(1, 1, 'fixed', 0, [])
    expect(repo.updatePullRequestHeadCommit).toHaveBeenCalledWith(1, 'new')
  })

  it('checks unanswered comments once per panel and compares every model with the same saved review', async () => {
    const findings = repo.getReviewForPr(1)!.findings
    const file = {
      filename: 'a.ts',
      status: 'added',
      additions: 1,
      deletions: 0,
      patch: '@@ -0,0 +1 @@\n+fixed'
    }
    const request = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method !== 'GET') throw new Error('No remote writes expected')
      const path = new URL(String(url)).pathname
      if (path.endsWith('/files')) return Response.json([file])
      if (path.endsWith('/compare/previous...head'))
        return Response.json({ merge_base_commit: { sha: 'previous' }, files: [file] })
      if (path.endsWith('/pulls/6'))
        return Response.json({
          head: { sha: 'head', ref: 'topic' },
          base: { sha: 'base', ref: 'main' },
          changed_files: 1
        })
      throw new Error(`Unexpected API call: ${path}`)
    })
    vi.stubGlobal('fetch', request)
    vi.mocked(assessFindingResolution).mockResolvedValue({
      verdict: 'resolved',
      explanation: 'Fixed in code'
    })
    vi.mocked(reviewPullRequest).mockResolvedValue({ findings: [], additions: [], raw: '{}' })
    registerIpcHandlers()
    const handler = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === IPC.prReviewPanel)?.[1]
    expect(
      await handler?.({} as IpcMainInvokeEvent, 1, ['one', 'two'], 'general', 'quick', 'follow-up')
    ).toEqual({ ok: true, data: { findings } })
    expect(assessFindingResolution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        finding: findings[0],
        replies: [],
        diffEvidence: expect.stringContaining('+fixed')
      }),
      'one'
    )
    expect(reviewPullRequest).toHaveBeenCalledTimes(2)
    for (const call of vi.mocked(reviewPullRequest).mock.calls) {
      expect(call[0].followUpPaths).toEqual(new Set(['a.ts']))
      expect(call[6]).toEqual(findings)
    }
    expect(repo.createReview).toHaveBeenCalledTimes(2)
    expect(vi.mocked(repo.createReview).mock.calls[1][5]?.settings.followUp).toMatchObject({
      base: 'previous',
      checks: [{ publicId: 'F-1', verdict: 'resolved' }]
    })
    expect(request.mock.calls.filter(([url]) => String(url).includes('/compare/'))).toHaveLength(1)

    const [run] = repo.listReviewSummaries(1)
    vi.mocked(repo.listReviewSummaries).mockReturnValue([{ ...run, reviewedCommit: 'head' }])
    const reply = { author: 'Author', text: 'Does this cover it?', date: '2026-12-29T11:00:00Z' }
    findings[0].comment!.replies = [reply]
    const single = vi
      .mocked(ipcMain.handle)
      .mock.calls.find(([channel]) => channel === IPC.prReview)?.[1]
    expect(
      await single?.({} as IpcMainInvokeEvent, 1, 'one', 'general', 'quick', 'follow-up')
    ).toEqual({ ok: true, data: { findings } })
    expect(assessFindingResolution).toHaveBeenCalledTimes(2)
    expect(assessFindingResolution).toHaveBeenLastCalledWith(
      expect.objectContaining({ replies: [reply] }),
      'one'
    )
    expect(vi.mocked(repo.createReview).mock.calls[2][5]?.settings.authorReplyDates).toEqual({
      1: [reply.date]
    })
    expect(reviewPullRequest).toHaveBeenCalledTimes(2)
    expect(request.mock.calls.filter(([url]) => String(url).includes('/compare/'))).toHaveLength(1)
  })
})

describe('repository profile PAT reuse IPC', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    const pats = new Map<string, string>([[source.id, 'source-test-credential']])
    vi.mocked(secrets.getAdoPat).mockImplementation((id) => pats.get(id ?? '') ?? null)
    vi.mocked(secrets.setAdoPat).mockImplementation((id, pat) => {
      if (pat) pats.set(id, pat)
      else pats.delete(id)
    })
    vi.mocked(repo.listRepositoryProfiles).mockReturnValue([source])
    vi.mocked(repo.getActiveRepositoryProfile).mockReturnValue(source)
    vi.mocked(repo.getSetting).mockReturnValue('')
    vi.mocked(repo.saveRepositoryProfile).mockImplementation(() => {
      vi.mocked(repo.listRepositoryProfiles).mockReturnValue([source, destination])
      return destination
    })
    registerIpcHandlers()
  })

  it('copies a trimmed source selection without exposing or linking the stored PAT', async () => {
    const result = await saveProfile({ patSourceProfileId: ' source ', pat: '  ' })

    expect(result).toMatchObject({
      ok: true,
      data: {
        repositoryProfiles: [
          { id: source.id, hasAdoPat: true },
          { id: destination.id, hasAdoPat: true }
        ]
      }
    })
    expect(secrets.assertSecureStorageAvailable).toHaveBeenCalledOnce()
    expect(secrets.setAdoPat).toHaveBeenCalledExactlyOnceWith(
      destination.id,
      'source-test-credential'
    )
    expect(disconnect).toHaveBeenCalledOnce()
    expect(JSON.stringify(result)).not.toContain('source-test-credential')

    secrets.setAdoPat(source.id, 'rotated-test-credential')
    expect(secrets.getAdoPat(destination.id)).toBe('source-test-credential')
  })

  it.each([
    {
      name: 'a conflicting new PAT',
      changes: { patSourceProfileId: source.id, pat: 'new-test-credential' },
      error: 'Choose an existing PAT or enter a new PAT, not both.'
    },
    {
      name: 'a deleted source profile',
      changes: { patSourceProfileId: 'deleted' },
      error: 'The repository profile selected for PAT reuse no longer exists.'
    },
    {
      name: 'a source without a PAT',
      changes: { patSourceProfileId: source.id },
      error: 'The selected repository profile has no available PAT to copy.'
    }
  ])('rejects $name before saving any profile or credential', async ({ changes, error }) => {
    secrets.setAdoPat(source.id, null)
    vi.mocked(secrets.setAdoPat).mockClear()

    await expect(saveProfile(changes)).resolves.toEqual({ ok: false, error })

    expect(repo.saveRepositoryProfile).not.toHaveBeenCalled()
    expect(secrets.setAdoPat).not.toHaveBeenCalled()
    expect(disconnect).not.toHaveBeenCalled()
  })

  it('rejects PAT reuse when secure credential storage is unavailable', async () => {
    vi.mocked(secrets.assertSecureStorageAvailable).mockImplementation(() => {
      throw new Error('Secure credential storage is unavailable.')
    })
    vi.mocked(secrets.getAdoPat).mockClear()

    await expect(saveProfile({ patSourceProfileId: source.id })).resolves.toEqual({
      ok: false,
      error: 'Secure credential storage is unavailable.'
    })
    expect(secrets.getAdoPat).not.toHaveBeenCalled()
    expect(repo.saveRepositoryProfile).not.toHaveBeenCalled()
    expect(secrets.setAdoPat).not.toHaveBeenCalled()
    expect(disconnect).not.toHaveBeenCalled()
  })

  it('still saves a new PAT when the source selection is blank', async () => {
    await expect(
      saveProfile({ patSourceProfileId: '  ', pat: ' new-test-credential ' })
    ).resolves.toMatchObject({ ok: true })

    expect(secrets.setAdoPat).toHaveBeenCalledExactlyOnceWith(destination.id, 'new-test-credential')
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('preserves the stored PAT when editing without either credential input', async () => {
    await expect(saveProfile({}, source.id)).resolves.toMatchObject({ ok: true })

    expect(repo.saveRepositoryProfile).toHaveBeenCalledWith(
      source.id,
      expect.objectContaining(input)
    )
    expect(secrets.getAdoPat(source.id)).toBe('source-test-credential')
    expect(secrets.assertSecureStorageAvailable).not.toHaveBeenCalled()
    expect(secrets.setAdoPat).not.toHaveBeenCalled()
    expect(disconnect).not.toHaveBeenCalled()
  })
})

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

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
vi.mock('../../src/main/db/repo', () => ({
  getCurrentRepositoryProfile: vi.fn(),
  withPullRequestProfile: vi.fn(),
  getPullRequest: vi.fn(),
  getReviewForPr: vi.fn(),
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
vi.mock('../../src/main/copilot/client', () => ({}))
vi.mock('../../src/main/mcp/adoClient', () => ({ disconnect: vi.fn() }))
vi.mock('../../src/main/mcp/adoService', () => ({}))
vi.mock('../../src/main/agent/reviewer', () => ({ locateFindingLine: vi.fn() }))
vi.mock('../../src/main/agent/skills', () => ({}))
vi.mock('../../src/main/agent/skillStore', () => ({}))
vi.mock('../../src/main/logger', () => ({}))
vi.mock('../../src/main/opencode', () => ({}))

import * as repo from '../../src/main/db/repo'
import { locateFindingLine } from '../../src/main/agent/reviewer'
import { secrets } from '../../src/main/secrets'
import { disconnect } from '../../src/main/mcp/adoClient'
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
      { ...base, id: 5, status: 'posted' },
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

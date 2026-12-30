import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import { diffLines } from 'diff'
import { join } from 'path'
import { IPC } from '../shared/ipc'
import {
  authorReplyDates,
  needsFindingLine,
  outstandingFindings,
  threadIsTerminal,
  verifiedFixes
} from '../shared/types'
import type {
  PrCommentThread,
  PrThreadId,
  ChangedFile,
  ChatMessage,
  CodeSnippet,
  CopilotModel,
  DeviceCodeInfo,
  FileDiff,
  Finding,
  FindingLocation,
  FindingStatus,
  FindingThreadResolutionResult,
  GitHubReviewDraft,
  GitHubPrAction,
  GitHubReviewEvent,
  GitHubReviewResult,
  PendingGitHubReview,
  IpcResult,
  OpenCodeCommitPreview,
  OpenCodeCommitResult,
  OpenCodeHandoff,
  OpenCodeStatus,
  OpenCodeSyncResult,
  PostedComment,
  PrAdoDetails,
  PullRequest,
  RepositoryProfileInput,
  Review,
  ReviewDepth,
  ReviewScope,
  FollowUpSummary,
  ReviewRunSettings,
  ReviewStatus,
  ReviewSummary,
  Settings,
  Skill,
  SkillInstructions
} from '../shared/types'
import { secrets } from './secrets'
import * as repo from './db/repo'
import * as auth from './copilot/auth'
import { listModels } from './copilot/client'
import { disconnect as disconnectAdoClients } from './mcp/adoClient'
import {
  listPullRequests,
  fetchPullRequestDescription,
  assertPullRequestUsesConfiguredRepository,
  fetchPullRequestSummary,
  fetchPullRequestHeadCommit,
  fetchPullRequestDiffRange,
  fetchPullRequestThreads,
  fetchPullRequestDetails,
  fetchPullRequestListMeta,
  setPullRequestVote,
  addSelfAsOptionalReviewer,
  setPullRequestStatus,
  setPullRequestDraft,
  setPullRequestThreadStatus,
  fetchCurrentUserDisplayName,
  fetchChangedFiles,
  fetchFileContent,
  fetchImageAsDataUrl,
  fetchPullRequestComments,
  replyAndResolvePullRequestThread,
  replyToPullRequestThread,
  postPullRequestComment
} from './mcp/adoService'
import { azureDevOps, azureReview, azureFollowUp } from './providers/azureDevOps'
import {
  followUpProvider,
  PullRequestHeadChanged,
  numberedPatch,
  type ReviewProvider,
  type ReviewChanges
} from './providers/reviewProvider'
import { validFindingLine } from './providers/reviewProvider'
import { githubRepository, listGitHubRepositories } from './providers/github'
import {
  assessFindingResolution,
  chatAboutPullRequest,
  draftComment,
  draftFollowUpReply,
  explainFinding,
  explainFileChange,
  explainPrComment,
  explainPullRequest,
  extractFindingFromChat,
  locateFindingLine,
  refineComment,
  reviewPullRequest
} from './agent/reviewer'
import { buildResolutionEvidence } from './agent/resolutionEvidence'
import { GENERAL_SKILL_ID, getSkill, listAllSkills, skillOverrideSettingKey } from './agent/skills'
import {
  importSkillFromFolder,
  importSkillFromGit,
  removeUserSkill,
  userSkillsDir
} from './agent/skillStore'
import { openLogs, logger } from './logger'
import {
  buildOpenCodeSeed,
  clearOpenCodeConfiguration,
  commitOpenCodeToPullRequest,
  containsInternalFindingNumber,
  configureOpenCode,
  createOpenCodeSession,
  detectOpenCode,
  getOpenCodeCommitPreview,
  getOpenCodeStatus,
  launchOpenCodeTui,
  messagesAfterOpenCodeAnchor,
  openCodeResolutionComment,
  readOpenCodeSession,
  readOpenCodeWorktreeFiles,
  RESOLUTION_COMMENT_MAX_LENGTH,
  resolutionCommentFromText,
  validateRepositoryCheckout
} from './opencode'

function ok<T>(data: T): IpcResult<T> {
  return { ok: true, data }
}

function fail(error: unknown): IpcResult<never> {
  return { ok: false, error: error instanceof Error ? error.message : String(error) }
}

// Run an async operation over items with a bounded number in flight at once, so
// large PR queues refresh quickly without spawning dozens of concurrent calls.
async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let index = 0
  const worker = async (): Promise<void> => {
    while (index < items.length) {
      const current = index++
      await fn(items[current])
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker())
  await Promise.all(workers)
}

// Use a per-call model override when provided, otherwise the Settings default.
function resolveModel(override?: string): string {
  const model = (override && override.trim()) || repo.getSetting('model')
  if (!model) throw new Error('No model selected. Choose one in Settings.')
  return model
}

function resolveReviewDepth(value?: string): ReviewDepth {
  return value === 'intensive' ? 'intensive' : 'quick'
}

function findingsSummaryForPr(prId: number): string {
  const review = repo.getReviewForPr(prId)
  return (review?.findings ?? [])
    .map((finding) => {
      const location = finding.filePath
        ? ` (${finding.filePath}${finding.line ? `:${finding.line}` : ''})`
        : ''
      return `- [${finding.publicId} · ${finding.bucket} · ${finding.status}] ${finding.title}${location}\n  ${finding.description}`
    })
    .join('\n')
}

function publicOpenCodeHandoff(handoff: repo.StoredOpenCodeHandoff): OpenCodeHandoff {
  return {
    findingId: handoff.findingId,
    findingPublicId: handoff.findingPublicId,
    sessionId: handoff.sessionId,
    worktreePath: handoff.worktreePath,
    branchName: handoff.branchName,
    baseCommit: handoff.baseCommit,
    lastPushedCommit: handoff.lastPushedCommit,
    changedFiles: handoff.changedFiles,
    fixAssessment: handoff.fixAssessment,
    prAssessment: handoff.prAssessment,
    createdAt: handoff.createdAt,
    lastSyncedAt: handoff.lastSyncedAt
  }
}

async function ensureOpenCodeHandoff(
  findingId: number,
  executablePath: string
): Promise<repo.StoredOpenCodeHandoff> {
  const existing = repo.getOpenCodeHandoffForFinding(findingId)
  if (existing) return existing

  const finding = repo.getFinding(findingId)
  if (!finding) throw new Error('Finding not found')
  const prId = repo.getPrIdForFinding(findingId)
  if (prId == null) throw new Error('Could not find the pull request for this finding.')
  const pullRequest = repo.getPullRequest(prId)
  if (!pullRequest) throw new Error('Pull request not found')
  const profile = repo.getCurrentRepositoryProfile()
  if (!profile?.localCheckoutPath) {
    throw new Error('Choose a local checkout for this repository in Settings first.')
  }
  const github = currentGitHub()
  if (!github) await assertPullRequestUsesConfiguredRepository(pullRequest.adoPrId)
  const checkoutPath = await validateRepositoryCheckout(profile.localCheckoutPath, profile)
  const context = await (
    github?.review(pullRequest.headCommit) ?? azureDevOps
  ).getPullRequestContext(pullRequest.adoPrId)
  const seed = buildOpenCodeSeed({
    pullRequest,
    pullRequestContext: context.summary,
    findingsSummary: findingsSummaryForPr(prId),
    priorComments: repo.listPostedComments(prId),
    history: repo.listChatMessages(prId),
    finding
  })
  const created = await createOpenCodeSession({
    executablePath,
    checkoutPath,
    github: !!github,
    worktreesRoot: join(app.getPath('userData'), 'opencode-worktrees'),
    pullRequest,
    seed,
    finding
  })
  return repo.createOpenCodeHandoff(prId, findingId, created)
}

// Add ourselves as an optional reviewer on a PR — best-effort and non-blocking.
// Only called when the user actually engages (posts a comment or changes the
// PR status), not merely for kicking off an automated review. addSelf skips our
// own PRs and no-ops if we're already a reviewer.
async function ensureSelfReviewer(prId: number): Promise<void> {
  if (repo.getCurrentRepositoryProfile()?.provider === 'github') return
  const pr = repo.getPullRequest(prId)
  if (!pr) return
  try {
    await addSelfAsOptionalReviewer(pr.adoPrId)
  } catch (e) {
    logger.warn(`could not add self as reviewer for pr id ${prId}`, {
      error: (e as Error).message
    })
  }
}

// GitHub stores the numeric root comment ID in the existing thread ID column.
async function syncCommentThreads(prId: number) {
  const pr = repo.getPullRequest(prId)
  if (!pr) return
  // Live comments belong to the current review's findings; durable comments are
  // the PR-level history that survives re-reviews. Sync both from one fetch.
  const live = repo.getPostedCommentsForPr(prId)
  const durable = repo.listPostedComments(prId)
  if (live.length === 0 && durable.length === 0) return
  const threads = await (currentGitHub()?.threadStates(pr.adoPrId) ??
    fetchPullRequestThreads(pr.adoPrId))
  const byId = new Map(threads.map((t) => [t.id, t]))
  for (const c of live) {
    const t = byId.get(c.threadId)
    if (!t) continue
    const replies = Math.max(0, t.commentCount - 1)
    repo.updateCommentThreadState(c.findingId, t.status, replies, t.replies)
  }
  for (const c of durable) {
    const t = byId.get(c.threadId)
    if (!t) continue
    const replies = Math.max(0, t.commentCount - 1)
    repo.updatePostedCommentThreadState(prId, c.threadId, t.status, replies, t.replies)
  }
  return byId
}

function currentGitHub() {
  const profile = repo.getCurrentRepositoryProfile()
  if (profile?.provider !== 'github') return null
  const token = secrets.getGitHubPat(profile.id)
  if (!token)
    throw new Error('GitHub repository token unavailable. Update the profile in Settings.')
  return githubRepository(token, profile.adoOrg, profile.adoRepo)
}

function pullRequestComments(number: number) {
  return currentGitHub()?.comments(number) ?? fetchPullRequestComments(number)
}

function reviewProvider() {
  return currentGitHub()?.review() ?? azureDevOps
}

async function pullRequestFileDiff(pr: PullRequest, path: string): Promise<FileDiff> {
  const github = currentGitHub()
  if (github) return github.fileDiff(pr.adoPrId, pr.headCommit, path)
  const range = await fetchPullRequestDiffRange(pr.adoPrId)
  const head = range.head || pr.headCommit || undefined
  const base = range.base || undefined
  const after =
    (await fetchFileContent(path, { commit: head, branch: pr.sourceBranch }).catch(() => null)) ??
    ''
  const before = base
    ? ((await fetchFileContent(path, { commit: base }).catch(() => null)) ?? '')
    : ''
  return buildFileDiff(path, before, after)
}

function readSettings(): Settings {
  const activeRepositoryProfile = repo.getActiveRepositoryProfile()
  const activeRepositoryProfileId = activeRepositoryProfile?.id ?? null
  return {
    adoOrg: repo.getSetting('adoOrg'),
    adoProject: repo.getSetting('adoProject'),
    adoRepo: repo.getSetting('adoRepo'),
    repositoryProfiles: repo.listRepositoryProfiles().map((profile) => ({
      ...profile,
      hasAdoPat: profile.provider !== 'github' && !!secrets.getAdoPat(profile.id),
      hasGitHubPat: profile.provider === 'github' && !!secrets.getGitHubPat(profile.id)
    })),
    activeRepositoryProfileId,
    model: repo.getSetting('model'),
    myIdentity: activeRepositoryProfile?.myIdentity ?? '',
    hasAdoPat: !!secrets.getAdoPat(activeRepositoryProfileId),
    copilotConnected: auth.isSignedIn()
  }
}

function send(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(channel, payload)
  }
}

function handlePullRequest<Args extends unknown[], Result>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, prId: number, ...args: Args) => Result | Promise<Result>
): void {
  ipcMain.handle(channel, (event, prId: number, ...args: Args) =>
    repo.withPullRequestProfile(prId, async () => handler(event, prId, ...args))
  )
}

function handleFinding<Args extends unknown[], Result>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, findingId: number, ...args: Args) => Result | Promise<Result>
): void {
  ipcMain.handle(channel, (event, findingId: number, ...args: Args) =>
    repo.withFindingProfile(findingId, async () => handler(event, findingId, ...args))
  )
}

export function registerIpcHandlers(): void {
  secrets.migrateLegacyAdoPat(
    repo
      .listRepositoryProfiles()
      .filter((profile) => profile.provider !== 'github')
      .map((profile) => profile.id)
  )

  // ---- settings ----
  ipcMain.handle(IPC.settingsGet, (): IpcResult<Settings> => ok(readSettings()))
  ipcMain.handle(
    IPC.githubRepositories,
    async (_e, token: string, includeOrganizations: boolean): Promise<IpcResult<string[]>> => {
      try {
        return ok(await listGitHubRepositories(token, includeOrganizations))
      } catch (e) {
        return fail(e)
      }
    }
  )

  ipcMain.handle(
    IPC.settingsSave,
    (_e, partial: Partial<Pick<Settings, 'model'>>): IpcResult<Settings> => {
      try {
        if (partial.model !== undefined) repo.setSetting('model', partial.model)
        return ok(readSettings())
      } catch (e) {
        return fail(e)
      }
    }
  )

  ipcMain.handle(
    IPC.repositoryProfileSave,
    async (
      _e,
      profileId: string | null,
      input: RepositoryProfileInput
    ): Promise<IpcResult<Settings>> => {
      try {
        let pat = typeof input.pat === 'string' ? input.pat.trim() : ''
        const patSourceProfileId = input.patSourceProfileId?.trim()
        if (pat && patSourceProfileId) {
          throw new Error('Choose an existing PAT or enter a new PAT, not both.')
        }
        if (pat || patSourceProfileId) secrets.assertSecureStorageAvailable()
        const localCheckoutPath = input.localCheckoutPath?.trim()
        const normalizedCheckout = localCheckoutPath
          ? await validateRepositoryCheckout(localCheckoutPath, input)
          : ''
        if (input.provider === 'github') {
          if (patSourceProfileId) throw new Error('GitHub requires a separate repository token.')
          const token = pat || (profileId && secrets.getGitHubPat(profileId))
          if (!token) throw new Error('Enter a GitHub repository token.')
          const login = await githubRepository(
            token,
            input.adoOrg.trim(),
            input.adoRepo.trim()
          ).validate()
          repo.saveRepositoryProfile(
            profileId,
            {
              ...input,
              localCheckoutPath: normalizedCheckout,
              myIdentity: login
            },
            pat ? (id) => secrets.setGitHubPat(id, pat) : undefined
          )
          return ok(readSettings())
        }
        if (patSourceProfileId) {
          if (
            !repo
              .listRepositoryProfiles()
              .some((profile) => profile.id === patSourceProfileId && profile.provider !== 'github')
          ) {
            throw new Error('The repository profile selected for PAT reuse no longer exists.')
          }
          pat = secrets.getAdoPat(patSourceProfileId) ?? ''
          if (!pat) throw new Error('The selected repository profile has no available PAT to copy.')
        }
        const saved = repo.saveRepositoryProfile(profileId, {
          ...input,
          localCheckoutPath: normalizedCheckout
        })
        if (pat) {
          secrets.setAdoPat(saved.id, pat)
          await disconnectAdoClients()
        }
        return ok(readSettings())
      } catch (e) {
        return fail(e)
      }
    }
  )

  ipcMain.handle(
    IPC.repositoryChooseCheckout,
    async (
      _e,
      expectedRepository: Pick<
        RepositoryProfileInput,
        'provider' | 'adoOrg' | 'adoProject' | 'adoRepo'
      >
    ): Promise<IpcResult<string | null>> => {
      try {
        const result = await dialog.showOpenDialog({
          title: 'Choose local repository checkout',
          properties: ['openDirectory']
        })
        if (result.canceled || !result.filePaths[0]) return ok(null)
        return ok(await validateRepositoryCheckout(result.filePaths[0], expectedRepository))
      } catch (e) {
        return fail(e)
      }
    }
  )

  ipcMain.handle(IPC.repositoryProfileSelect, (_e, profileId: string): IpcResult<Settings> => {
    try {
      repo.selectRepositoryProfile(profileId)
      return ok(readSettings())
    } catch (e) {
      return fail(e)
    }
  })

  ipcMain.handle(
    IPC.repositoryProfileDelete,
    async (_e, profileId: string): Promise<IpcResult<Settings>> => {
      try {
        repo.deleteRepositoryProfile(profileId)
        secrets.setAdoPat(profileId, null)
        secrets.setGitHubPat(profileId, null)
        await disconnectAdoClients()
        return ok(readSettings())
      } catch (e) {
        return fail(e)
      }
    }
  )

  ipcMain.handle(
    IPC.detectIdentity,
    async (_e, profileId: string, organization: string): Promise<IpcResult<string>> => {
      try {
        const org = typeof organization === 'string' ? organization.trim() : ''
        if (!org) throw new Error('Enter the Azure DevOps organization first')
        const name = await repo.withRepositoryProfile(profileId, () =>
          fetchCurrentUserDisplayName(org)
        )
        if (!name) throw new Error('Could not determine your Azure DevOps display name')
        return ok(name)
      } catch (e) {
        return fail(e)
      }
    }
  )

  ipcMain.handle(IPC.openCodeStatus, async (): Promise<IpcResult<OpenCodeStatus>> => {
    try {
      return ok(await getOpenCodeStatus())
    } catch (e) {
      return fail(e)
    }
  })

  ipcMain.handle(IPC.openCodeDetect, async (): Promise<IpcResult<OpenCodeStatus>> => {
    try {
      return ok(await detectOpenCode())
    } catch (e) {
      return fail(e)
    }
  })

  ipcMain.handle(IPC.openCodeChoose, async (): Promise<IpcResult<OpenCodeStatus>> => {
    try {
      const result = await dialog.showOpenDialog({
        title: 'Choose OpenCode executable',
        properties: ['openFile']
      })
      if (result.canceled || !result.filePaths[0]) return ok(await getOpenCodeStatus())
      return ok(await configureOpenCode(result.filePaths[0]))
    } catch (e) {
      return fail(e)
    }
  })

  ipcMain.handle(IPC.openCodeClear, (): IpcResult<OpenCodeStatus> => {
    try {
      return ok(clearOpenCodeConfiguration())
    } catch (e) {
      return fail(e)
    }
  })

  // ---- copilot auth ----
  ipcMain.handle(IPC.copilotStartLogin, async (): Promise<IpcResult<DeviceCodeInfo>> => {
    try {
      const info = await auth.startDeviceLogin()
      // Kick off polling in the background; report status via events.
      void auth
        .pollForToken(info.interval)
        .then(() => send(IPC.copilotLoginStatus, { status: 'success' }))
        .catch((e: Error) => send(IPC.copilotLoginStatus, { status: 'error', error: e.message }))
      return ok(info)
    } catch (e) {
      return fail(e)
    }
  })

  ipcMain.handle(IPC.copilotCancelLogin, (): IpcResult<null> => {
    auth.cancelDeviceLogin()
    return ok(null)
  })

  ipcMain.handle(IPC.copilotSignOut, (): IpcResult<Settings> => {
    auth.signOut()
    return ok(readSettings())
  })

  ipcMain.handle(IPC.copilotListModels, async (): Promise<IpcResult<CopilotModel[]>> => {
    try {
      return ok(await listModels())
    } catch (e) {
      return fail(e)
    }
  })

  // ---- skills ----

  // A skill's default instructions (from the built-in definition) with the
  // user's override — if any — spliced in. Kept in one place so both the
  // read/write IPCs and the reviewer resolve skills identically.
  function readSkillInstructions(skillId: string): SkillInstructions | null {
    const skill = getSkill(skillId)
    if (!skill) return null
    const override = repo.getSetting(skillOverrideSettingKey(skillId))
    return {
      skillId: skill.id,
      instructions: override || skill.instructions,
      isDefault: !override,
      defaultInstructions: skill.instructions
    }
  }

  ipcMain.handle(IPC.skillList, (): IpcResult<Skill[]> => {
    try {
      return ok(listAllSkills())
    } catch (e) {
      return fail(e)
    }
  })

  ipcMain.handle(IPC.skillGetInstructions, (_e, skillId: string): IpcResult<SkillInstructions> => {
    try {
      const res = readSkillInstructions(skillId)
      if (!res) throw new Error(`Unknown skill: ${skillId}`)
      return ok(res)
    } catch (e) {
      return fail(e)
    }
  })

  ipcMain.handle(
    IPC.skillSaveInstructions,
    (_e, skillId: string, instructions: string): IpcResult<SkillInstructions> => {
      try {
        const skill = getSkill(skillId)
        if (!skill) throw new Error(`Unknown skill: ${skillId}`)
        // An empty value (or the exact default) resets to the skill's default.
        const trimmed = (instructions ?? '').trim()
        const value = trimmed && trimmed !== skill.instructions.trim() ? trimmed : ''
        repo.setSetting(skillOverrideSettingKey(skillId), value)
        const res = readSkillInstructions(skillId)
        if (!res) throw new Error(`Unknown skill: ${skillId}`)
        return ok(res)
      } catch (e) {
        return fail(e)
      }
    }
  )

  // Import an external ("user") skill from a SKILL.md folder the user selects.
  ipcMain.handle(IPC.skillImport, async (): Promise<IpcResult<Skill>> => {
    try {
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
      const result = await dialog.showOpenDialog(win, {
        title: 'Select a skill folder (containing SKILL.md)',
        properties: ['openDirectory']
      })
      if (result.canceled || result.filePaths.length === 0) {
        throw new Error('Import cancelled.')
      }
      const skill = importSkillFromFolder(result.filePaths[0])
      return ok(skill)
    } catch (e) {
      return fail(e)
    }
  })

  // Import an external skill directly from a Git repository (optionally pinned
  // to a ref and/or a subdirectory: "<url>#<ref>:<subdir>").
  ipcMain.handle(IPC.skillImportGit, async (_e, spec: string): Promise<IpcResult<Skill>> => {
    try {
      const skill = await importSkillFromGit(spec)
      return ok(skill)
    } catch (e) {
      return fail(e)
    }
  })

  // Reveal the imported-skills folder in the OS file manager.
  ipcMain.handle(IPC.skillOpenFolder, async (): Promise<IpcResult<null>> => {
    try {
      await shell.openPath(userSkillsDir())
      return ok(null)
    } catch (e) {
      return fail(e)
    }
  })

  // Remove an imported user skill (built-ins can't be removed). Also clears any
  // saved instruction override for it.
  ipcMain.handle(IPC.skillRemove, (_e, skillId: string): IpcResult<Skill[]> => {
    try {
      const skill = getSkill(skillId)
      if (!skill) throw new Error(`Unknown skill: ${skillId}`)
      if (skill.source !== 'user') throw new Error('Built-in skills cannot be removed.')
      removeUserSkill(skillId)
      repo.setSetting(skillOverrideSettingKey(skillId), '')
      return ok(listAllSkills())
    } catch (e) {
      return fail(e)
    }
  })

  // ---- pull requests ----
  ipcMain.handle(IPC.prListCached, (): IpcResult<PullRequest[]> => {
    // Instant, local-only: return the last synced PRs from the DB without
    // touching Azure DevOps. The renderer refreshes from ADO in the background.
    try {
      return ok(repo.listPullRequests())
    } catch (e) {
      return fail(e)
    }
  })

  ipcMain.handle(IPC.prGitHubClosed, async (): Promise<IpcResult<PullRequest[]>> => {
    try {
      const profile = repo.getActiveRepositoryProfile()
      const github = currentGitHub()
      if (!profile || !github) throw new Error('Select a GitHub repository.')
      const closed = await github.listPullRequests('closed')
      return ok(
        closed.map((pr) => {
          const id = repo.upsertPullRequest({ ...pr, repo: profile.id })
          const saved = repo.getPullRequest(id)
          if (!saved) throw new Error('Could not load the closed PR.')
          return saved
        })
      )
    } catch (e) {
      return fail(e)
    }
  })
  ipcMain.handle(IPC.prList, async (): Promise<IpcResult<PullRequest[]>> => {
    try {
      const activeProfile = repo.getActiveRepositoryProfile()
      if (!activeProfile) throw new Error('Select a repository profile first.')
      return await repo.withRepositoryProfile(activeProfile.id, async () => {
        const github = currentGitHub()
        const prs = github ? await github.listPullRequests() : await listPullRequests()
        // Reconcile: anything not in the active set becomes inactive (hidden).
        repo.markAllPullRequestsInactive(activeProfile.id)
        for (const pr of prs) repo.upsertPullRequest({ ...pr, repo: activeProfile.id })
        // A profile can be switched while this network request is in flight.
        // The fetched rows stay safely partitioned, but skip optional enrichment
        // once another profile owns the visible queue.
        if (repo.getSetting('activeRepositoryProfileId') !== activeProfile.id) {
          return ok(repo.listPullRequests(activeProfile.id))
        }
        // Refresh reply badges on both providers, limiting concurrent requests to the remote API.
        await mapWithConcurrency(
          repo.getPrIdsWithPostedComments(activeProfile.id),
          6,
          async (prId) => {
            try {
              await syncCommentThreads(prId)
            } catch (e) {
              logger.warn(`could not sync comments for pr id ${prId}`, {
                error: (e as Error).message
              })
            }
          }
        )
        if (github) {
          const queue = repo.listPullRequests(activeProfile.id)
          const requested = new Map(
            prs.map((item) => [item.adoPrId, 'requested' in item ? item.requested : []])
          )
          await mapWithConcurrency(queue, 4, async (pr) => {
            const users = requested.get(pr.adoPrId)
            if (!users) return
            try {
              const activity = await github.reviewActivity(
                pr.adoPrId,
                users,
                activeProfile.myIdentity
              )
              repo.updatePrAdoMeta(pr.id, { ...activity, isDraft: pr.isDraft })
              Object.assign(pr, activity)
            } catch (error) {
              logger.warn(`Could not refresh GitHub review activity for PR #${pr.adoPrId}`, {
                error: (error as Error).message
              })
              pr.githubReviewers = { requested: users, decisions: [], unavailable: true }
            }
          })
          return ok(queue)
        }
        // Refresh the authoritative head commit for already-reviewed PRs so the
        // list can flag those that changed since review. The list tool's commit
        // field is unreliable, so use the same per-PR source the reviewer uses.
        await mapWithConcurrency(
          repo
            .listPullRequests(activeProfile.id)
            .filter((pr) => pr.reviewStatus === 'reviewed' || pr.reviewStatus === 'in_progress'),
          6,
          async (pr) => {
            try {
              const head = await fetchPullRequestHeadCommit(pr.adoPrId)
              if (head && head !== pr.headCommit) repo.updatePullRequestHeadCommit(pr.id, head)
            } catch (e) {
              logger.warn(`could not refresh head commit for pr id ${pr.id}`, {
                error: (e as Error).message
              })
            }
          }
        )
        // Enrich the list with live Azure DevOps metadata (draft, reviewer
        // approvals/votes, comment count) — the MCP list omits reviewer votes.
        await mapWithConcurrency(repo.listPullRequests(activeProfile.id), 6, async (pr) => {
          try {
            const meta = await fetchPullRequestListMeta(pr.adoPrId)
            if (meta) repo.updatePrAdoMeta(pr.id, meta)
          } catch (e) {
            logger.warn(`could not fetch ADO metadata for pr id ${pr.id}`, {
              error: (e as Error).message
            })
          }
        })
        return ok(repo.listPullRequests(activeProfile.id))
      })
    } catch (e) {
      return fail(e)
    }
  })

  handlePullRequest(IPC.prGet, async (_e, prId: number): Promise<IpcResult<PullRequest | null>> => {
    try {
      let pr = repo.getPullRequest(prId)
      if (!pr) return ok(null)
      if (repo.getCurrentRepositoryProfile()?.provider === 'github') return ok(pr)

      // The list tool often omits the description; fetch it on demand.
      if (!pr.description.trim()) {
        try {
          const desc = await fetchPullRequestDescription(pr.adoPrId)
          if (desc && desc.trim()) repo.updatePullRequestDescription(prId, desc)
        } catch (e) {
          logger.warn(`could not fetch description for pr id ${prId}`, {
            error: (e as Error).message
          })
        }
      }

      // Refresh the head commit so re-review detection is current.
      try {
        const head = await fetchPullRequestHeadCommit(pr.adoPrId)
        if (head && head !== pr.headCommit) repo.updatePullRequestHeadCommit(prId, head)
      } catch (e) {
        logger.warn(`could not refresh head commit for pr id ${prId}`, {
          error: (e as Error).message
        })
      }

      pr = repo.getPullRequest(prId)
      return ok(pr)
    } catch (e) {
      return fail(e)
    }
  })

  // Refresh the PR summary and cached queue metadata from the current provider.
  handlePullRequest(
    IPC.prRefresh,
    async (_e, prId: number): Promise<IpcResult<PullRequest | null>> => {
      try {
        const existing = repo.getPullRequest(prId)
        if (!existing) return ok(null)
        const github = currentGitHub()
        if (github) {
          const latest = await github.getPullRequest(existing.adoPrId)
          const activity = await github.reviewActivity(
            existing.adoPrId,
            latest.requested,
            repo.getCurrentRepositoryProfile()?.myIdentity ?? ''
          )
          repo.updatePullRequestSummary(prId, latest)
          repo.updatePullRequestHeadCommit(prId, latest.headCommit)
          repo.updatePrAdoMeta(prId, { ...activity, isDraft: latest.isDraft })
          const updated = repo.getPullRequest(prId)
          return ok(updated ? { ...updated, ...activity } : null)
        }

        // Fetch the mutable PR fields, head commit and ADO metadata in parallel
        // — each is optional and failures shouldn't block the others.
        const [summaryRes, headRes, metaRes] = await Promise.allSettled([
          fetchPullRequestSummary(existing.adoPrId),
          fetchPullRequestHeadCommit(existing.adoPrId),
          fetchPullRequestListMeta(existing.adoPrId)
        ])

        if (summaryRes.status === 'fulfilled' && summaryRes.value) {
          repo.updatePullRequestSummary(prId, summaryRes.value)
        } else if (summaryRes.status === 'rejected') {
          logger.warn(`could not refresh summary for pr id ${prId}`, {
            error: (summaryRes.reason as Error).message
          })
        }

        if (headRes.status === 'fulfilled' && headRes.value) {
          repo.updatePullRequestHeadCommit(prId, headRes.value)
        } else if (headRes.status === 'rejected') {
          logger.warn(`could not refresh head commit for pr id ${prId}`, {
            error: (headRes.reason as Error).message
          })
        }

        if (metaRes.status === 'fulfilled' && metaRes.value) {
          repo.updatePrAdoMeta(prId, metaRes.value)
        } else if (metaRes.status === 'rejected') {
          logger.warn(`could not refresh ADO metadata for pr id ${prId}`, {
            error: (metaRes.reason as Error).message
          })
        }

        return ok(repo.getPullRequest(prId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(IPC.prGetReview, (_e, prId: number): IpcResult<Review | null> => {
    try {
      return ok(repo.getReviewForPr(prId))
    } catch (e) {
      return fail(e)
    }
  })

  handlePullRequest(IPC.prGetReviewHistory, (_e, prId: number): IpcResult<ReviewSummary[]> => {
    try {
      return ok(repo.listReviewSummaries(prId))
    } catch (e) {
      return fail(e)
    }
  })

  handlePullRequest(
    IPC.prSetReviewStatus,
    (_e, prId: number, status: ReviewStatus): IpcResult<PullRequest | null> => {
      try {
        repo.setReviewStatus(prId, status)
        // Changing the PR status counts as engaging with it: put us on as reviewer.
        void ensureSelfReviewer(prId)
        return ok(repo.getPullRequest(prId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prGetAdoDetails,
    async (_e, prId: number): Promise<IpcResult<PrAdoDetails | null>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) return ok(null)
        const details = await fetchPullRequestDetails(pr.adoPrId)
        if (details) repo.updatePrCommentCount(prId, details.commentCount)
        return ok(details)
      } catch (e) {
        return fail(e)
      }
    }
  )

  const postingFindings = new Set<number>()
  // File-wide findings should not trigger another Copilot call on every draft edit or reopen.
  const checkedLines = new Map<number, string>()
  const submittingReviews = new Set<number>()
  handlePullRequest(
    IPC.prGitHubState,
    async (
      _e,
      prId: number,
      head: string,
      action: GitHubPrAction
    ): Promise<IpcResult<PullRequest>> => {
      try {
        const pr = repo.getPullRequest(prId)
        const github = currentGitHub()
        if (!pr || !github || !head || head !== pr.headCommit)
          throw new Error('Refresh the GitHub PR before changing its state.')
        if (submittingReviews.has(prId))
          throw new Error('Wait for the review submission to finish.')
        const latest = await github.changeState(pr.adoPrId, head, action)
        repo.upsertPullRequest({
          ...latest,
          repo: pr.repo,
          approvals: pr.approvals,
          reviewerCount: pr.reviewerCount
        })
        const updated = repo.getPullRequest(prId)
        if (!updated) throw new Error('GitHub was updated. Refresh to load the new state.')
        return ok(updated)
      } catch (e) {
        return fail(e)
      }
    }
  )
  handlePullRequest(
    IPC.prSetReviewQueued,
    (_e, prId: number, ids: number[], queued: boolean): IpcResult<null> => {
      try {
        if (repo.getCurrentRepositoryProfile()?.provider !== 'github')
          throw new Error('Select a GitHub pull request.')
        if (submittingReviews.has(prId) || ids.some((id) => postingFindings.has(id)))
          throw new Error('Wait for posting to finish.')
        repo.setReviewQueued(prId, ids, queued)
        return ok(null)
      } catch (error) {
        return fail(error)
      }
    }
  )
  handlePullRequest(
    IPC.prPendingGitHubReview,
    async (_e, prId: number): Promise<IpcResult<PendingGitHubReview | null>> => {
      try {
        const pr = repo.getPullRequest(prId)
        const github = currentGitHub()
        if (!pr || !github) throw new Error('Select a GitHub pull request.')
        return ok(await github.pendingReview(pr.adoPrId))
      } catch (error) {
        return fail(error)
      }
    }
  )
  handlePullRequest(
    IPC.prSubmitGitHubReview,
    async (
      _e,
      prId: number,
      head: string,
      event: GitHubReviewEvent,
      body: string,
      drafts: GitHubReviewDraft[],
      pending: PendingGitHubReview | null
    ): Promise<IpcResult<GitHubReviewResult>> => {
      if (submittingReviews.has(prId)) return fail('A review is already being submitted.')
      const locked: number[] = []
      submittingReviews.add(prId)
      try {
        const pr = repo.getPullRequest(prId)
        const github = currentGitHub()
        if (!pr || !github) throw new Error('Select a GitHub pull request.')
        if (pr.headCommit !== head) throw new Error('Refresh the PR before submitting your review.')
        if (pr.reviewStatus === 'reviewing')
          throw new Error('Wait for the current review to finish.')
        const findings = drafts.length ? repo.validateReviewDrafts(prId, head, drafts) : []
        for (const [i, finding] of findings.entries()) {
          if (postingFindings.has(finding.id))
            throw new Error('This comment is already being posted.')
          if (containsInternalFindingNumber(drafts[i].body, finding.publicId)) {
            throw new Error('Remove internal finding numbers from the comment before posting')
          }
          postingFindings.add(finding.id)
          locked.push(finding.id)
        }
        const { url, reviewId } = await github.submitReview(
          pr.adoPrId,
          head,
          event,
          body,
          drafts,
          pending
        )
        try {
          // Save the submission before any further requests, even if GitHub delays listing threads.
          if (drafts.length) {
            repo.markReviewDraftsPosted(drafts)
            repo.recomputeReviewStatus(prId)
          }
          if (event === 'APPROVE' && repo.getPullRequest(prId)?.headCommit === head) {
            repo.setReviewStatus(prId, 'reviewed')
          }
          if (drafts.length) {
            const threads = await github.reviewThreads(pr.adoPrId, reviewId, drafts)
            for (const [i, finding] of findings.entries()) {
              const threadId = threads.get(finding.id)
              if (threadId != null) {
                repo.markCommentPosted(finding.id, threadId)
                repo.recordPostedComment({
                  prId,
                  threadId,
                  findingPublicId: finding.publicId,
                  findingTitle: finding.title,
                  bucket: finding.bucket,
                  commentText: drafts[i].body
                })
              }
            }
            if (threads.size !== drafts.length)
              throw new Error('Not all comment threads could be linked.')
          }
          return ok({ url, warning: null })
        } catch (error) {
          const warning = `Review submitted on GitHub. Do not resubmit. Local sync failed: ${error instanceof Error ? error.message : String(error)}`
          logger.warn(warning)
          return ok({ url, warning })
        }
      } catch (error) {
        return fail(error)
      } finally {
        submittingReviews.delete(prId)
        for (const id of locked) postingFindings.delete(id)
      }
    }
  )

  handlePullRequest(
    IPC.prSetVote,
    async (_e, prId: number, vote: number): Promise<IpcResult<PrAdoDetails | null>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        await setPullRequestVote(pr.adoPrId, vote)
        // Approving (or approving with suggestions) in ADO marks it reviewed here.
        if (vote >= 5) repo.setReviewStatus(prId, 'reviewed')
        logger.info(`set reviewer vote ${vote} on ADO PR #${pr.adoPrId}`)
        return ok(await fetchPullRequestDetails(pr.adoPrId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prSetAdoStatus,
    async (
      _e,
      prId: number,
      status: 'active' | 'abandoned'
    ): Promise<IpcResult<PrAdoDetails | null>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        await setPullRequestStatus(pr.adoPrId, status)
        void ensureSelfReviewer(prId)
        logger.info(`set ADO status '${status}' on PR #${pr.adoPrId}`)
        return ok(await fetchPullRequestDetails(pr.adoPrId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prSetDraft,
    async (_e, prId: number, isDraft: boolean): Promise<IpcResult<PrAdoDetails | null>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        await setPullRequestDraft(pr.adoPrId, isDraft)
        void ensureSelfReviewer(prId)
        logger.info(`set draft=${isDraft} on ADO PR #${pr.adoPrId}`)
        return ok(await fetchPullRequestDetails(pr.adoPrId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prGetPostedComments,
    async (_e, prId: number): Promise<IpcResult<PostedComment[]>> => {
      try {
        // Best-effort refresh so thread status/conversation are current.
        try {
          await syncCommentThreads(prId)
        } catch (e) {
          logger.warn(`could not sync posted comments for pr id ${prId}`, {
            error: (e as Error).message
          })
        }
        return ok(repo.listPostedComments(prId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prRefreshComments,
    async (_e, prId: number): Promise<IpcResult<Review | null>> => {
      try {
        await syncCommentThreads(prId)
        return ok(repo.getReviewForPr(prId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prExplainDescription,
    async (_e, prId: number, modelArg?: string): Promise<IpcResult<string>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const model = resolveModel(modelArg)
        // Explain from the actual changes (diffs/files) via tools, using the
        // description only as a hint — it may be missing, wrong, or out of date.
        return ok(
          await explainPullRequest(reviewProvider(), pr.adoPrId, model, pr.description, (message) =>
            send(IPC.prExplainProgress, { prId, message })
          )
        )
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prExplainFileChange,
    async (_e, prId: number, path: string, modelArg?: string): Promise<IpcResult<string>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const model = resolveModel(modelArg)

        const diff = await pullRequestFileDiff(pr, path)
        if (diff.unavailable) throw new Error(diff.unavailable)
        if (diff.lines.length === 0) {
          return ok('This file has no line changes to explain (metadata or rename only).')
        }
        const diffText = diff.lines
          .filter((l) => l.kind !== 'gap')
          .map((l) => (l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' ') + l.text)
          .join('\n')
          .slice(0, 12000)

        return ok(await explainFileChange(path, diffText, model))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prGetAdoComments,
    async (_e, prId: number): Promise<IpcResult<PrCommentThread[]>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        return ok(await pullRequestComments(pr.adoPrId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prExplainAdoComment,
    async (
      _e,
      prId: number,
      filePath: string | null,
      line: number | null,
      commentText: string,
      modelArg?: string
    ): Promise<IpcResult<string>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const model = resolveModel(modelArg)

        // Best-effort: attach the diff of the commented file so the explanation
        // can reference the actual change. Never let this block the explanation.
        let diffText: string | undefined
        if (filePath) {
          try {
            const diff = await pullRequestFileDiff(pr, filePath)
            const text = diff.lines
              .filter((l) => l.kind !== 'gap')
              .map((l) => (l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' ') + l.text)
              .join('\n')
              .slice(0, 8000)
            diffText = text || undefined
          } catch (error) {
            logger.warn('Could not load optional comment diff', { error: (error as Error).message })
          }
        }

        return ok(await explainPrComment({ filePath, line, commentText, diffText }, model))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prGetCodeSnippet,
    async (
      _e,
      prId: number,
      filePath: string,
      line: number | null
    ): Promise<IpcResult<CodeSnippet | null>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        if (!filePath) return ok(null)
        const github = currentGitHub()
        if (github) {
          const content = await github.readFile(filePath, pr.headCommit)
          return ok(buildDiffSnippet(filePath, content, content, line))
        }
        const range = await fetchPullRequestDiffRange(pr.adoPrId)
        const headCommit = range.head || pr.headCommit || undefined
        const baseCommit = range.base || undefined
        const after =
          (await fetchFileContent(filePath, {
            commit: headCommit,
            branch: pr.sourceBranch || undefined
          }).catch(() => null)) ?? ''
        const before = baseCommit
          ? ((await fetchFileContent(filePath, { commit: baseCommit }).catch(() => null)) ?? '')
          : ''
        return ok(buildDiffSnippet(filePath, before, after, line))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prSetGitHubThreadStatus,
    async (_e, prId: number, threadId: PrThreadId, status: string): Promise<IpcResult<null>> => {
      try {
        const github = currentGitHub()
        const pr = repo.getPullRequest(prId)
        if (!github || !pr || typeof threadId !== 'string' || !/^inline:\d+$/.test(threadId)) {
          throw new Error('Select a GitHub inline conversation.')
        }
        await github.setThreadStatus(pr.adoPrId, Number(threadId.slice('inline:'.length)), status)
        return ok(null)
      } catch (error) {
        return fail(error)
      }
    }
  )

  handlePullRequest(
    IPC.prReplyToComment,
    async (
      _e,
      prId: number,
      threadId: PrThreadId,
      content: string
    ): Promise<IpcResult<PrCommentThread[]>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const text = content.trim()
        if (!text) throw new Error('Reply is empty')
        const github = currentGitHub()
        if (github) return ok(await github.reply(pr.adoPrId, threadId, text))
        if (typeof threadId !== 'number') throw new Error('Invalid Azure DevOps thread ID.')
        await replyToPullRequestThread(pr.adoPrId, threadId, text)
        // Return the refreshed threads so the UI shows the new reply immediately.
        return ok(await fetchPullRequestComments(pr.adoPrId))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prGetChangedFiles,
    async (_e, prId: number): Promise<IpcResult<ChangedFile[]>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const github = currentGitHub()
        if (github) return ok(await github.changedFiles(pr.adoPrId, pr.headCommit))
        const { base, head } = await fetchPullRequestDiffRange(pr.adoPrId)
        if (!base || !head) {
          throw new Error('Could not determine the PR base/head commits')
        }
        const files = await fetchChangedFiles(base, head)
        return ok(files)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prGetFileDiff,
    async (_e, prId: number, path: string): Promise<IpcResult<FileDiff>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        return ok(await pullRequestFileDiff(pr, path))
      } catch (e) {
        return fail(e)
      }
    }
  )

  ipcMain.handle(IPC.prFetchImage, async (_e, url: string): Promise<IpcResult<string | null>> => {
    try {
      if (!url || typeof url !== 'string') return ok(null)
      return ok(await fetchImageAsDataUrl(url))
    } catch (e) {
      return fail(e)
    }
  })

  interface FollowUp {
    summary: FollowUpSummary
    provider: ReviewProvider
    authorReplyDates: ReturnType<typeof authorReplyDates>
  }

  async function followUpContext(pr: PullRequest, base: string, head: string) {
    const github = currentGitHub()
    const changes = github
      ? await github.followUp(pr.adoPrId, base, head)
      : await azureFollowUp(pr.adoPrId, base, head, buildFileDiff)
    const patches = new Map<string, string>()
    async function evidence(diff: ReviewChanges, finding: Finding, label: string) {
      const primary = diff.paths.find(
        (path) => path.replace(/^\/+/, '') === finding.filePath?.replace(/^\/+/, '')
      )
      const files = diff.paths.filter((path) => path !== primary)
      if (primary) files.unshift(primary)
      await mapWithConcurrency(files.slice(0, 20), 4, async (path) => {
        const key = label + path
        if (patches.has(key)) return
        const file = await diff.getDiff(path)
        patches.set(key, file.unavailable ?? numberedPatch(file))
      })
      return buildResolutionEvidence(
        files.slice(0, 20).map((path) => ({ path, patch: patches.get(label + path)! })),
        primary ?? null,
        finding.line
      )
    }
    return {
      provider: followUpProvider(github ? 'GitHub' : 'Azure DevOps', base, head, changes),
      source: {
        paths: [...new Set([...changes.delta.paths, ...changes.current.paths])],
        readFile: changes.readFile
      },
      async evidenceFor(finding: Finding) {
        const recent = await evidence(changes.delta, finding, 'delta:')
        const current = await evidence(changes.current, finding, 'current:')
        return [
          recent && `Changes since the previous review:\n${recent}`,
          current && `Current PR diff:\n${current}`
        ]
          .filter(Boolean)
          .join('\n\n')
      }
    }
  }

  async function prepareFollowUp(
    pr: PullRequest,
    head: string,
    model: string,
    skillId: string
  ): Promise<FollowUp> {
    // Sign-off can advance the mutable PR review marker without an actual review.
    const base = repo.listReviewSummaries(pr.id)[0]?.reviewedCommit
    if (!base || !head) throw new Error('Run a full review first to establish a comparison commit.')
    const findings = outstandingFindings(repo.getReviewForPr(pr.id)?.findings ?? [])
    send(IPC.prReviewProgress, { prId: pr.id, message: 'Comparing with the last review…' })
    const { provider, evidenceFor, source } = await followUpContext(pr, base, head)
    const skill = getSkill(skillId) ?? getSkill(GENERAL_SKILL_ID)
    const summary: FollowUpSummary = { base, checks: [] }
    for (const finding of findings) {
      const comment = finding.comment
      send(IPC.prReviewProgress, {
        prId: pr.id,
        message: `Checking ${finding.publicId} against the latest code…`
      })
      const assessment = await assessFindingResolution(
        {
          finding,
          commentText: comment.draftText,
          replies: comment.replies,
          source: { ...source, toolAllowlist: skill?.toolAllowlist },
          diffEvidence: await evidenceFor(finding)
        },
        model
      )
      if (repo.getOpenCodeHandoffForFinding(finding.id))
        repo.setOpenCodePrAssessment(finding.id, assessment, head)
      summary.checks.push({
        publicId: finding.publicId,
        title: finding.title,
        threadId: comment.threadId,
        ...assessment
      })
    }
    return {
      summary,
      provider,
      authorReplyDates: authorReplyDates(
        pr.author,
        findings.map((f) => f.comment)
      )
    }
  }

  handlePullRequest(
    IPC.prDraftFollowUpReply,
    async (_e, prId: number, runId: number, threadId: number): Promise<IpcResult<string>> => {
      try {
        const pr = repo.getPullRequest(prId)
        const run = repo.listReviewSummaries(prId)[0]
        const summary = run?.settings?.followUp
        if (
          !pr ||
          pr.status !== 'active' ||
          !summary ||
          run.id !== runId ||
          !run.reviewedCommit ||
          run.reviewedCommit !== pr.headCommit
        )
          throw new Error('Run a follow-up review on the latest commit before drafting a reply.')
        const finding = repo
          .getReviewForPr(prId)
          ?.findings.find((f) => f.comment?.threadId === threadId)
        const check = summary.checks.find(
          (c) =>
            c.publicId === finding?.publicId &&
            (c.threadId != null ? c.threadId === threadId : c.title === finding?.title)
        )
        if (!finding || finding.comment?.status !== 'posted' || !check)
          throw new Error('The original follow-up comment is no longer available.')
        const thread = (await syncCommentThreads(prId))?.get(threadId)
        if (!thread?.commentCount || threadIsTerminal(thread.status))
          throw new Error('The original conversation is no longer active.')
        const skill = run.settings?.skills[0]
        const instructions =
          repo.getSetting(skillOverrideSettingKey(skill?.id ?? GENERAL_SKILL_ID)) ||
          skill?.instructions ||
          ''
        const context = await followUpContext(pr, summary.base, run.reviewedCommit)
        const text = await draftFollowUpReply(
          {
            instructions,
            commit: run.reviewedCommit,
            file: finding.filePath,
            original: finding.comment.draftText,
            replies: thread.replies,
            assessment: { verdict: check.verdict, explanation: check.explanation },
            source: { ...context.source, toolAllowlist: skill?.toolAllowlist },
            changes: await context.evidenceFor(finding)
          },
          resolveModel(run.settings?.models[0] || run.model)
        )
        if (containsInternalFindingNumber(text, finding.publicId))
          throw new Error('The draft contained an internal finding number. Please try again.')
        return ok(text)
      } catch (e) {
        if (e instanceof PullRequestHeadChanged) {
          repo.updatePullRequestHeadCommit(prId, e.head)
          return fail('Run a follow-up review on the latest commit before drafting a reply.')
        }
        return fail(e)
      }
    }
  )

  // Run a single reviewer pass for one model. Extracted so it can be reused by
  // both the single-model handler and the multi-model "panel review" handler.
  // The caller owns the surrounding lifecycle (setting 'reviewing' status,
  // emitting prReviewDone, etc.) so we don't fire duplicate events when
  // stacking reviewers.
  async function runReviewerPass(
    prId: number,
    model: string,
    headCommit: string,
    skillId: string,
    depth: ReviewDepth,
    reviewModels: string[],
    followUp: FollowUp | undefined,
    onProgress: (message: string) => void
  ): Promise<void> {
    const pr = repo.getPullRequest(prId)
    if (!pr) throw new Error('Pull request not found')
    const skill = getSkill(skillId) ?? getSkill(GENERAL_SKILL_ID)
    if (!skill) throw new Error('No review skill available')
    const override = repo.getSetting(skillOverrideSettingKey(skill.id))
    const instructions = override || skill.instructions
    const priorComments = followUp ? [] : repo.listPostedComments(prId)
    const settings: ReviewRunSettings = {
      ...(followUp ? { followUp: followUp.summary } : {}),
      authorReplyDates: followUp?.authorReplyDates ?? authorReplyDates(pr.author, priorComments),
      depth,
      models: [...reviewModels],
      skills: [
        {
          id: skill.id,
          name: skill.name,
          description: skill.description,
          source: skill.source,
          version: skill.version ?? null,
          instructions,
          instructionsOverridden: override.length > 0,
          filePatterns: [...(skill.filePatterns ?? [])],
          toolAllowlist: [...(skill.toolAllowlist ?? [])]
        }
      ]
    }
    const { findings, additions, raw } =
      followUp?.provider.followUpPaths?.size === 0
        ? { findings: [], additions: [], raw: '{"findings":[]}' }
        : await reviewPullRequest(
            followUp?.provider ??
              currentGitHub()?.review(headCommit) ??
              azureReview(pr.adoPrId, headCommit, buildFileDiff),
            pr.adoPrId,
            model,
            instructions,
            onProgress,
            priorComments,
            // Existing findings the new agent should not duplicate: everything raised
            // by other models, plus this model's own findings that we preserve (those
            // with a posted comment).
            (repo.getReviewForPr(prId)?.findings ?? []).filter(
              (f) =>
                !!followUp || f.model !== model || f.comment?.status === 'posted' || f.reviewQueued
            ),
            skill,
            depth
          )
    const reviewId = repo.createReview(prId, model, findings, raw, headCommit, {
      settings,
      contributedFindings: additions.map((addition) => addition.publicId)
    })
    // The review pass already checked its own findings. Other models' findings may still need locating.
    if (findings.some((f) => f.filePath && !f.line)) {
      for (const f of repo.getReviewForPr(prId)?.findings ?? []) {
        if (f.reviewId === reviewId && f.anchorCommit === headCommit && !f.line)
          checkedLines.set(f.id, headCommit)
      }
    }
    // Merge this model's contributions into other agents' existing findings.
    repo.applyContributions(prId, model, additions)
    logger.info(
      `review pass completed for pr id ${prId} (${model}, skill=${skill.id}, depth=${depth}): ${findings.length} new finding(s), ${additions.length} contribution(s)`
    )
  }

  // Fetch the current head commit for the PR, updating the stored copy. Used at
  // the start of a review so we can detect later changes.
  async function captureHeadCommit(prId: number): Promise<string> {
    const pr = repo.getPullRequest(prId)
    if (!pr) throw new Error('Pull request not found')
    let headCommit = pr.headCommit
    const github = currentGitHub()
    if (github) {
      const latest = await github.getPullRequest(pr.adoPrId)
      repo.updatePullRequestSummary(prId, latest)
      repo.updatePullRequestHeadCommit(prId, latest.headCommit)
      return latest.headCommit
    }
    try {
      const fetched = await fetchPullRequestHeadCommit(pr.adoPrId)
      if (fetched) {
        headCommit = fetched
        repo.updatePullRequestHeadCommit(prId, fetched)
      }
    } catch (e) {
      logger.warn(`could not fetch head commit for pr id ${prId}`, {
        error: (e as Error).message
      })
    }
    return headCommit
  }

  handlePullRequest(
    IPC.prReview,
    async (
      _e,
      prId: number,
      modelArg?: string,
      skillIdArg?: string,
      depthArg?: string,
      scope: ReviewScope = 'full'
    ): Promise<IpcResult<Review>> => {
      if (scope !== 'full' && scope !== 'follow-up') return fail('Unknown review scope.')
      if (submittingReviews.has(prId)) return fail('Wait for the GitHub submission to finish.')
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const model = resolveModel(modelArg)
        const skillId = (skillIdArg ?? '').trim() || GENERAL_SKILL_ID
        const depth = resolveReviewDepth(depthArg)

        // Capture the current status/conversation of previously posted comments
        // before this re-review replaces the old findings, so that history is kept.
        try {
          await syncCommentThreads(prId)
        } catch (e) {
          if (scope === 'follow-up') throw e
          logger.warn(`could not sync comment threads before re-review for pr id ${prId}`, {
            error: (e as Error).message
          })
        }

        if (submittingReviews.has(prId)) return fail('Wait for the GitHub submission to finish.')
        repo.setReviewStatus(prId, 'reviewing')
        send(IPC.prReviewProgress, { prId, message: `Starting ${depth} review…` })
        logger.info(
          `review started for pr id ${prId} (#${pr.adoPrId}) with model ${model}, skill ${skillId}, depth ${depth}`
        )

        const headCommit = await captureHeadCommit(prId)
        const followUp =
          scope === 'follow-up' ? await prepareFollowUp(pr, headCommit, model, skillId) : undefined
        await runReviewerPass(
          prId,
          model,
          headCommit,
          skillId,
          depth,
          [model],
          followUp,
          (message) => send(IPC.prReviewProgress, { prId, message })
        )
        // A fresh review has untriaged (open) findings, so this lands as
        // 'in_progress'; it only becomes 'reviewed' once every finding is handled.
        repo.recomputeReviewStatus(prId)

        const review = repo.getReviewForPr(prId)
        if (!review) throw new Error('Review was not saved')
        send(IPC.prReviewDone, { prId, status: 'reviewed' })
        return ok(review)
      } catch (e) {
        repo.setReviewStatus(prId, 'error')
        logger.error(`review failed for pr id ${prId}`, { error: (e as Error).message })
        send(IPC.prReviewDone, { prId, status: 'error' })
        return fail(e)
      }
    }
  )

  // Panel review: run several reviewers sequentially so their scrutiny stacks.
  // Each pass sees the findings the earlier ones raised, so overlaps become
  // "+1" contributions and only genuinely new issues are added.
  handlePullRequest(
    IPC.prReviewPanel,
    async (
      _e,
      prId: number,
      modelsArg: string[],
      skillIdArg?: string,
      depthArg?: string,
      scope: ReviewScope = 'full'
    ): Promise<IpcResult<Review>> => {
      if (scope !== 'full' && scope !== 'follow-up') return fail('Unknown review scope.')
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const models = Array.isArray(modelsArg)
          ? Array.from(new Set(modelsArg.map((m) => (m ?? '').trim()).filter(Boolean)))
          : []
        if (models.length === 0) throw new Error('No reviewers selected.')
        const skillId = (skillIdArg ?? '').trim() || GENERAL_SKILL_ID
        const depth = resolveReviewDepth(depthArg)

        try {
          await syncCommentThreads(prId)
        } catch (e) {
          if (scope === 'follow-up') throw e
          logger.warn(`could not sync comment threads before panel review for pr id ${prId}`, {
            error: (e as Error).message
          })
        }

        if (submittingReviews.has(prId)) return fail('Wait for the GitHub submission to finish.')
        repo.setReviewStatus(prId, 'reviewing')
        send(IPC.prReviewProgress, {
          prId,
          message: `Starting ${depth} panel review with ${models.length} reviewer${models.length === 1 ? '' : 's'}…`
        })
        logger.info(
          `panel review started for pr id ${prId} (#${pr.adoPrId}) with models: ${models.join(', ')}, skill ${skillId}, depth ${depth}`
        )

        const headCommit = await captureHeadCommit(prId)
        const followUp =
          scope === 'follow-up'
            ? await prepareFollowUp(pr, headCommit, models[0], skillId)
            : undefined
        let completed = 0
        for (let i = 0; i < models.length; i++) {
          const model = models[i]
          const prefix = `Reviewer ${i + 1}/${models.length} · ${model}`
          send(IPC.prReviewProgress, { prId, message: `${prefix} · starting…` })
          try {
            await runReviewerPass(
              prId,
              model,
              headCommit,
              skillId,
              depth,
              models,
              followUp,
              (message) => send(IPC.prReviewProgress, { prId, message: `${prefix} · ${message}` })
            )
            completed++
          } catch (e) {
            // Don't abandon the whole panel because one reviewer failed — log,
            // surface via progress, and continue with the remaining models.
            logger.error(`panel review: reviewer ${model} failed for pr id ${prId}`, {
              error: (e as Error).message
            })
            send(IPC.prReviewProgress, {
              prId,
              message: `${prefix} · failed: ${(e as Error).message}`
            })
          }
        }

        if (!completed) throw new Error('All selected reviewers failed. No new review was saved.')
        repo.recomputeReviewStatus(prId)
        const review = repo.getReviewForPr(prId)
        if (!review) throw new Error('Review was not saved')
        send(IPC.prReviewDone, { prId, status: 'reviewed' })
        return ok(review)
      } catch (e) {
        repo.setReviewStatus(prId, 'error')
        logger.error(`panel review failed for pr id ${prId}`, { error: (e as Error).message })
        send(IPC.prReviewDone, { prId, status: 'error' })
        return fail(e)
      }
    }
  )

  // ---- findings ----
  handleFinding(
    IPC.findingSetStatus,
    (_e, findingId: number, status: FindingStatus): IpcResult<null> => {
      try {
        if (postingFindings.has(findingId)) throw new Error('Wait for posting to finish.')
        repo.setFindingStatus(findingId, status)
        // Triaging a finding may complete (or re-open) the PR's review.
        const prId = repo.getPrIdForFinding(findingId)
        if (prId != null) repo.recomputeReviewStatus(prId)
        return ok(null)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingExplain,
    async (_e, findingId: number, modelArg?: string): Promise<IpcResult<string>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        const model = resolveModel(modelArg)
        const explanation = await explainFinding(finding, model)
        repo.setFindingExplanation(findingId, explanation)
        return ok(explanation)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prResolveVerified,
    async (_e, prId: number, runId: number, findingIds: number[]): Promise<IpcResult<null>> => {
      try {
        const pr = repo.getPullRequest(prId)
        const run = repo.listReviewSummaries(prId)[0]
        if (
          !pr ||
          pr.status !== 'active' ||
          pr.reviewStatus === 'reviewing' ||
          run?.id !== runId ||
          !run?.reviewedCommit ||
          run.reviewedCommit !== pr.headCommit
        )
          throw new Error('The PR or review changed. Refresh before resolving conversations.')
        const fixes = verifiedFixes(run, repo.getReviewForPr(prId)?.findings ?? []).filter((f) =>
          findingIds.includes(f.id)
        )
        if (!fixes.length || fixes.length !== findingIds.length)
          throw new Error(
            'Only outstanding conversations verified by the latest follow-up can be resolved.'
          )
        const threads = await syncCommentThreads(prId)
        const github = currentGitHub()
        for (const finding of fixes) {
          const threadId = finding.comment!.threadId!
          const thread = threads?.get(threadId)
          if (!thread?.status || !thread.commentCount)
            throw new Error(
              `Could not verify the conversation for ${finding.publicId}. Refresh and try again.`
            )
          if (threadIsTerminal(thread.status)) continue
          const head = github
            ? (await github.getPullRequest(pr.adoPrId)).headCommit
            : await fetchPullRequestHeadCommit(pr.adoPrId)
          if (head !== run.reviewedCommit) {
            if (head) repo.updatePullRequestHeadCommit(prId, head)
            throw new Error(
              'Could not confirm the reviewed commit. Refresh and run a new follow-up review.'
            )
          }
          try {
            if (github) await github.setThreadStatus(pr.adoPrId, threadId, 'fixed')
            else await setPullRequestThreadStatus(pr.adoPrId, threadId, 'fixed')
          } catch (error) {
            throw new Error(
              `Stopped at ${finding.publicId}: ${error instanceof Error ? error.message : String(error)}`
            )
          }
          repo.updateCommentThreadState(
            finding.id,
            'fixed',
            thread.commentCount - 1,
            thread.replies
          )
          repo.updatePostedCommentThreadState(
            prId,
            threadId,
            'fixed',
            thread.commentCount - 1,
            thread.replies
          )
        }
        return ok(null)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prChat,
    async (
      _e,
      prId: number,
      message: string,
      modelArg?: string,
      findingId?: number
    ): Promise<IpcResult<string>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const text = message.trim()
        if (!text) throw new Error('Message is empty')
        if (findingId != null && repo.getPrIdForFinding(findingId) !== prId) {
          throw new Error('The selected finding does not belong to this pull request.')
        }
        const model = resolveModel(modelArg)
        const findingsSummary = findingsSummaryForPr(prId)
        const priorComments = repo.listPostedComments(prId)
        const scopedHistory = repo
          .listChatMessages(prId)
          .filter(
            (chatMessage) =>
              findingId == null ||
              chatMessage.findingId == null ||
              chatMessage.findingId === findingId
          )
        const history: ChatMessage[] = [
          ...scopedHistory,
          { role: 'user', content: text, findingId }
        ]
        const reply = await chatAboutPullRequest(
          reviewProvider(),
          { prNumber: pr.adoPrId, findingsSummary, priorComments, history },
          model
        )
        // Only persist once the turn succeeds, so a failed call leaves no orphan.
        repo.addChatMessages(prId, [
          { role: 'user', content: text, findingId },
          { role: 'assistant', content: reply, findingId }
        ])
        return ok(reply)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.findingCreateFromChat,
    async (
      _e,
      prId: number,
      assistantMessage: string,
      modelArg?: string
    ): Promise<IpcResult<Finding>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const text = assistantMessage.trim()
        if (!text) throw new Error('Nothing to turn into a finding')
        const model = resolveModel(modelArg)
        const history = repo.listChatMessages(prId)
        const draft = await extractFindingFromChat(
          reviewProvider(),
          { prNumber: pr.adoPrId, assistantMessage: text, history },
          model
        )
        const finding = repo.addManualFinding(prId, model, draft)
        // A new open finding may move the PR back into an in-progress state.
        repo.recomputeReviewStatus(prId)
        return ok(finding)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.findingCreateFromAdoComment,
    async (
      _e,
      prId: number,
      threadId: PrThreadId,
      modelArg?: string
    ): Promise<IpcResult<Finding>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr) throw new Error('Pull request not found')
        const model = resolveModel(modelArg)

        // Look up the thread live so we always work from the current text and
        // status, not whatever the renderer had cached.
        const threads = await pullRequestComments(pr.adoPrId)
        const thread = threads.find((t) => t.id === threadId)
        if (!thread) throw new Error('Comment thread not found')
        if (thread.comments.length === 0) throw new Error('Comment thread is empty')

        const locLabel = thread.filePath
          ? `${thread.filePath}${thread.line ? `:${thread.line}` : ''}`
          : 'general PR comment'
        const conversation = thread.comments.map((c) => `${c.author}: ${c.content}`).join('\n\n')
        const assistantMessage =
          `A reviewer left this comment on ${locLabel}. Turn the concern it raises ` +
          `into a review finding:\n\n${conversation}`

        const draft = await extractFindingFromChat(
          reviewProvider(),
          { prNumber: pr.adoPrId, assistantMessage, history: [] },
          model
        )
        // Prefer the thread's own anchor when the model didn't pick one — the
        // reviewer already told us exactly which file/line the concern is about.
        if (!draft.filePath && thread.filePath) draft.filePath = thread.filePath
        if (thread.outdated || thread.leftSide) draft.line = null
        else if (draft.line == null && thread.line != null) draft.line = thread.line

        const finding = repo.addManualFinding(prId, model, draft)
        repo.recomputeReviewStatus(prId)
        return ok(finding)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(IPC.prChatHistory, (_e, prId: number): IpcResult<ChatMessage[]> => {
    try {
      return ok(repo.listChatMessages(prId))
    } catch (e) {
      return fail(e)
    }
  })

  handlePullRequest(IPC.prChatClear, (_e, prId: number): IpcResult<null> => {
    try {
      repo.clearChatMessages(prId)
      return ok(null)
    } catch (e) {
      return fail(e)
    }
  })

  handlePullRequest(IPC.prOpenCodeHandoffs, (_e, prId: number): IpcResult<OpenCodeHandoff[]> => {
    try {
      return ok(repo.listOpenCodeHandoffs(prId).map(publicOpenCodeHandoff))
    } catch (e) {
      return fail(e)
    }
  })

  handleFinding(
    IPC.findingOpenCodeStart,
    async (_e, findingId: number): Promise<IpcResult<OpenCodeHandoff>> => {
      try {
        const status = await getOpenCodeStatus()
        if (!status.available || !status.executablePath) {
          throw new Error(status.error ?? 'Configure OpenCode in Settings first.')
        }
        const handoff = await ensureOpenCodeHandoff(findingId, status.executablePath)
        await launchOpenCodeTui(status.executablePath, handoff.worktreePath, handoff.sessionId)
        return ok(publicOpenCodeHandoff(handoff))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingOpenCodeReopen,
    async (_e, findingId: number): Promise<IpcResult<OpenCodeHandoff>> => {
      try {
        const status = await getOpenCodeStatus()
        if (!status.available || !status.executablePath) {
          throw new Error(status.error ?? 'Configure OpenCode in Settings first.')
        }
        const handoff = repo.getOpenCodeHandoffForFinding(findingId)
        if (!handoff) throw new Error('No OpenCode work session exists for this finding.')
        await launchOpenCodeTui(status.executablePath, handoff.worktreePath, handoff.sessionId)
        return ok(publicOpenCodeHandoff(handoff))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingOpenCodeSync,
    async (_e, findingId: number): Promise<IpcResult<OpenCodeSyncResult>> => {
      try {
        const status = await getOpenCodeStatus()
        if (!status.available || !status.executablePath) {
          throw new Error(status.error ?? 'Configure OpenCode in Settings first.')
        }
        const handoff = repo.getOpenCodeHandoffForFinding(findingId)
        if (!handoff) throw new Error('No OpenCode work session exists for this finding.')
        const snapshot = await readOpenCodeSession(
          status.executablePath,
          handoff.worktreePath,
          handoff.sessionId
        )
        const imported = messagesAfterOpenCodeAnchor(
          snapshot.messages,
          handoff.seedMessageId,
          handoff.lastSyncedMessageId
        )
        const synced = repo.applyOpenCodeSync(
          findingId,
          imported.messages,
          imported.lastMessageId,
          snapshot.changedFiles
        )
        return ok({
          handoff: publicOpenCodeHandoff(synced),
          importedMessages: imported.messages.length,
          inProgress: imported.inProgress
        })
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingOpenCodeCheckFix,
    async (_e, findingId: number, modelArg?: string): Promise<IpcResult<OpenCodeHandoff>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        const handoff = repo.getOpenCodeHandoffForFinding(findingId)
        if (!handoff) throw new Error('No OpenCode work session exists for this finding.')
        const files = await readOpenCodeWorktreeFiles(
          handoff.worktreePath,
          handoff.baseCommit,
          finding.filePath
        )
        const diffEvidence = buildResolutionEvidence(files, finding.filePath)
        const assessment = await assessFindingResolution(
          {
            finding,
            commentText: finding.comment?.draftText ?? finding.description,
            replies: finding.comment?.replies ?? [],
            diffEvidence,
            evidenceKind: 'worktree'
          },
          resolveModel(modelArg)
        )
        return ok(publicOpenCodeHandoff(repo.setOpenCodeFixAssessment(findingId, assessment)))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingOpenCodeResolutionComment,
    async (_e, findingId: number): Promise<IpcResult<string>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        const handoff = repo.getOpenCodeHandoffForFinding(findingId)
        if (!handoff) throw new Error('No OpenCode work session exists for this finding.')
        const prId = repo.getPrIdForFinding(findingId)
        if (prId == null) throw new Error('Could not find the pull request for this finding.')

        let liveError: string | null = null
        const status = await getOpenCodeStatus()
        if (status.available && status.executablePath) {
          try {
            const snapshot = await readOpenCodeSession(
              status.executablePath,
              handoff.worktreePath,
              handoff.sessionId
            )
            const comment = openCodeResolutionComment(
              snapshot.messages,
              handoff.seedMessageId,
              finding.publicId
            )
            if (comment) return ok(comment)
          } catch (error) {
            liveError = error instanceof Error ? error.message : String(error)
          }
        } else {
          liveError = status.error ?? 'OpenCode is not available.'
        }

        const syncedMessages = repo.listChatMessages(prId)
        for (let index = syncedMessages.length - 1; index >= 0; index -= 1) {
          const message = syncedMessages[index]
          if (
            message.source !== 'opencode' ||
            message.role !== 'assistant' ||
            message.findingId !== findingId
          ) {
            continue
          }
          const comment = resolutionCommentFromText(message.content, finding.publicId)
          if (comment) return ok(comment)
        }

        throw new Error(
          liveError
            ? `Could not load a completed OpenCode response for this finding. ${liveError}`
            : 'OpenCode has not produced a completed response for this finding yet.'
        )
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingOpenCodeCommitPreview,
    async (_e, findingId: number): Promise<IpcResult<OpenCodeCommitPreview>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        const handoff = repo.getOpenCodeHandoffForFinding(findingId)
        if (!handoff) throw new Error('No OpenCode work session exists for this finding.')
        const prId = repo.getPrIdForFinding(findingId)
        const pr = prId == null ? null : repo.getPullRequest(prId)
        if (!pr?.sourceBranch) throw new Error('The pull request source branch is unknown.')
        return ok(
          await getOpenCodeCommitPreview({
            worktreePath: handoff.worktreePath,
            branchName: handoff.branchName,
            baseCommit: handoff.baseCommit,
            lastPushedCommit: handoff.lastPushedCommit,
            knownPrHeadCommit: pr.headCommit,
            sourceBranch: pr.sourceBranch,
            findingPublicId: finding.publicId,
            findingTitle: finding.title
          })
        )
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingOpenCodeCommit,
    async (
      _e,
      findingId: number,
      commitMessage: string,
      snapshotId: string
    ): Promise<IpcResult<OpenCodeCommitResult>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        const handoff = repo.getOpenCodeHandoffForFinding(findingId)
        if (!handoff) throw new Error('No OpenCode work session exists for this finding.')
        const prId = repo.getPrIdForFinding(findingId)
        const pr = prId == null ? null : repo.getPullRequest(prId)
        if (!pr?.sourceBranch) throw new Error('The pull request source branch is unknown.')
        const profile = repo.getCurrentRepositoryProfile()
        if (!profile)
          throw new Error('Could not find the repository profile for this pull request.')
        await validateRepositoryCheckout(handoff.worktreePath, profile)
        await currentGitHub()?.assertPublishTarget(pr.adoPrId, pr.sourceBranch, pr.headCommit)
        const result = await commitOpenCodeToPullRequest(
          {
            worktreePath: handoff.worktreePath,
            branchName: handoff.branchName,
            baseCommit: handoff.baseCommit,
            lastPushedCommit: handoff.lastPushedCommit,
            knownPrHeadCommit: pr.headCommit,
            sourceBranch: pr.sourceBranch,
            findingPublicId: finding.publicId,
            findingTitle: finding.title
          },
          commitMessage,
          snapshotId
        )
        repo.setOpenCodeLastPushedCommit(findingId, result.commit)
        repo.updatePullRequestHeadCommit(pr.id, result.commit)
        return ok(result)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handlePullRequest(
    IPC.prLocateFindingLines,
    async (_e, prId: number, head: string): Promise<IpcResult<FindingLocation[]>> => {
      try {
        const pr = repo.getPullRequest(prId)
        if (!pr || !head || pr.headCommit !== head)
          throw new Error('The PR changed. Refresh to load the latest diff.')
        if (pr.status !== 'active' || pr.reviewStatus === 'reviewing') return ok([])
        const findings = (repo.getReviewForPr(prId)?.findings ?? []).filter(
          (f) =>
            needsFindingLine(f, head) &&
            checkedLines.get(f.id) !== head &&
            !postingFindings.has(f.id)
        )
        if (!findings.length) return ok([])
        const model = resolveModel()
        const github = currentGitHub()?.review(head)
        const provider = github ?? azureReview(pr.adoPrId, head, buildFileDiff)
        if (github) await github.getPullRequestContext(pr.adoPrId)
        const locations: FindingLocation[] = []
        await mapWithConcurrency(findings, 2, async (finding) => {
          const { id, filePath } = finding
          if (!filePath) return
          try {
            const diff = await provider.getDiff(filePath)
            const line = await locateFindingLine(finding, diff, model)
            const current = repo.getFinding(id)
            if (!current || !needsFindingLine(current, head) || postingFindings.has(id)) return
            if (line != null) repo.setFindingLine(id, head, line)
            checkedLines.set(id, head)
            locations.push({ id, line })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            logger.warn(`Could not locate finding ${id}`, { error: message })
            locations.push({ id, line: null, error: message })
          }
        })
        return ok(locations)
      } catch (error) {
        return fail(error)
      }
    }
  )

  handleFinding(
    IPC.findingLocateLine,
    async (_e, findingId: number, line: number, head: string): Promise<IpcResult<number>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding?.filePath) throw new Error('Select a finding with a file.')
        if (finding.comment?.status === 'posted')
          throw new Error('Posted comments cannot be moved.')
        if (finding.status !== 'open') throw new Error('Reopen the finding before moving it.')
        const prId = repo.getPrIdForFinding(findingId)
        const pr = prId == null ? null : repo.getPullRequest(prId)
        if (!pr || !head || head !== pr.headCommit)
          throw new Error('The PR changed. Refresh the PR to load the latest diff.')
        const path = finding.filePath.replace(/^\/+/, '')
        const github = currentGitHub()
        const diff = await (github
          ? github.fileDiff(pr.adoPrId, head, path)
          : azureReview(pr.adoPrId, head, buildFileDiff).getDiff(path))
        if (diff.unavailable) throw new Error(diff.unavailable)
        if (!validFindingLine(diff, line))
          throw new Error(
            'No reliable line found. Choose a line in Files or leave the finding unanchored.'
          )
        if (postingFindings.has(findingId)) throw new Error('This finding is being posted.')
        repo.setFindingLine(findingId, head, line)
        return ok(line)
      } catch (error) {
        return fail(error)
      }
    }
  )

  handleFinding(
    IPC.findingGetCode,
    async (_e, findingId: number): Promise<IpcResult<CodeSnippet | null>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        if (!finding.filePath) return ok(null)

        const review = repo.getReviewById(finding.reviewId)
        const pr = review ? repo.getPullRequest(review.prId) : null

        const reviewedHead = finding.anchorCommit || review?.reviewedCommit
        const github = currentGitHub()
        if (github && pr) {
          const path = finding.filePath.replace(/^\/+/, '')
          const content = await github.readFile(path, reviewedHead || pr.headCommit)
          return ok(buildDiffSnippet(path, content, content, finding.line))
        }
        const range = pr ? await fetchPullRequestDiffRange(pr.adoPrId) : null
        const headCommit = reviewedHead || range?.head || pr?.headCommit || undefined
        const baseCommit = range?.base || undefined

        // Fetch "after" (head) and "before" (base) versions of the file.
        const after =
          (await fetchFileContent(finding.filePath, {
            commit: headCommit,
            branch: pr?.sourceBranch || undefined
          }).catch(() => null)) ?? ''
        const before = baseCommit
          ? ((await fetchFileContent(finding.filePath, { commit: baseCommit }).catch(() => null)) ??
            '')
          : ''

        const snippet = buildDiffSnippet(finding.filePath, before, after, finding.line)
        return ok(snippet)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingDraftComment,
    async (_e, findingId: number, modelArg?: string): Promise<IpcResult<string>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        const model = resolveModel(modelArg)
        const text = await draftComment(finding, model)
        saveDraft(findingId, text)
        return ok(text)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingRefineComment,
    async (
      _e,
      findingId: number,
      instruction: string,
      modelArg?: string
    ): Promise<IpcResult<string>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        if (!finding.comment) throw new Error('Draft a comment before refining it')
        const model = resolveModel(modelArg)
        const text = await refineComment(finding.comment.draftText, instruction, model)
        saveDraft(findingId, text)
        return ok(text)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingUpdateComment,
    (_e, findingId: number, text: string): IpcResult<null> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding) throw new Error('Finding not found')
        saveDraft(findingId, text)
        return ok(null)
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingSetThreadStatus,
    async (_e, findingId: number, status: string): Promise<IpcResult<Review | null>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding?.comment?.threadId) {
          throw new Error('This finding has no posted comment thread to update')
        }
        const review = repo.getReviewById(finding.reviewId)
        const pr = review ? repo.getPullRequest(review.prId) : null
        if (!pr) throw new Error('Could not find the pull request for this finding')
        const github = currentGitHub()
        if (github) {
          await github.setThreadStatus(pr.adoPrId, finding.comment.threadId, status)
        } else {
          await setPullRequestThreadStatus(pr.adoPrId, finding.comment.threadId, status)
        }
        logger.info(
          `set comment thread ${finding.comment.threadId} to '${status}' on PR #${pr.adoPrId}`
        )
        // Refresh local thread status/replies to reflect the change.
        await syncCommentThreads(pr.id)
        return ok(repo.getReviewForPr(pr.id))
      } catch (e) {
        return fail(e)
      }
    }
  )

  handleFinding(
    IPC.findingCommentAndResolve,
    async (
      _e,
      findingId: number,
      content: string
    ): Promise<IpcResult<FindingThreadResolutionResult>> => {
      try {
        const finding = repo.getFinding(findingId)
        if (!finding?.comment?.threadId) {
          throw new Error('This finding has no posted comment thread to resolve')
        }
        if (typeof content !== 'string') throw new Error('Enter a valid reply')
        const text = content.trim().replace(/\s+/g, ' ')
        if (!text) throw new Error('Reply is empty')
        if (text.length > RESOLUTION_COMMENT_MAX_LENGTH) {
          throw new Error(`Keep the reply to ${RESOLUTION_COMMENT_MAX_LENGTH} characters or fewer`)
        }
        if (containsInternalFindingNumber(text, finding.publicId)) {
          throw new Error('Remove internal finding numbers from the reply before posting')
        }
        const review = repo.getReviewById(finding.reviewId)
        const pr = review ? repo.getPullRequest(review.prId) : null
        if (!pr) throw new Error('Could not find the pull request for this finding')

        const github = currentGitHub()
        const result = await (github?.replyAndResolve ?? replyAndResolvePullRequestThread)(
          pr.adoPrId,
          finding.comment.threadId,
          text
        )
        let warning = result.warning
        try {
          await syncCommentThreads(pr.id)
        } catch (error) {
          const syncWarning = `${github ? 'GitHub' : 'Azure DevOps'} was updated, but BotSpector could not refresh the thread. ${error instanceof Error ? error.message : String(error)}`
          warning = warning ? `${warning} ${syncWarning}` : syncWarning
        }
        logger.info(`commented on finding ${finding.publicId} thread`, {
          adoPrId: pr.adoPrId,
          threadId: finding.comment.threadId,
          resolved: result.resolved
        })
        return ok({ resolved: result.resolved, warning })
      } catch (e) {
        return fail(e)
      }
    }
  )

  function saveDraft(findingId: number, text: string): void {
    if (
      postingFindings.has(findingId) ||
      repo.getFinding(findingId)?.comment?.status === 'posted'
    ) {
      throw new Error('Cannot edit a comment during or after posting.')
    }
    repo.upsertComment(findingId, text)
  }
  handleFinding(IPC.findingPostComment, async (_e, findingId: number): Promise<IpcResult<null>> => {
    if (postingFindings.has(findingId)) return fail('This comment is already being posted.')
    postingFindings.add(findingId)
    try {
      const finding = repo.getFinding(findingId)
      if (!finding) throw new Error('Finding not found')
      if (!finding.comment) throw new Error('Draft a comment before posting')
      if (finding.comment.status === 'posted') throw new Error('This comment was already posted.')
      if (finding.status !== 'open') throw new Error('Reopen the finding before posting.')
      if (finding.reviewQueued)
        throw new Error('Remove this draft from the review before posting separately.')

      // Find the PR this finding belongs to.
      const review = repo.getReviewById(finding.reviewId)
      const pr = review ? repo.getPullRequest(review.prId) : null
      if (!pr) throw new Error('Could not find the pull request for this finding')

      // Post only the comment text; the finding id/severity are tracked
      // internally via the thread ID and never included in the remote comment.
      const body = finding.comment.draftText.trim()
      if (containsInternalFindingNumber(body, finding.publicId)) {
        throw new Error('Remove internal finding numbers from the comment before posting')
      }
      const github = currentGitHub()
      logger.info(`posting comment for ${finding.publicId} to PR #${pr.adoPrId}`)
      const threadId = github
        ? await github.postFinding(
            pr.adoPrId,
            finding.anchorCommit || repo.findingSourceCommit(findingId),
            body,
            finding.filePath,
            finding.line
          )
        : await postPullRequestComment(pr.adoPrId, body, finding.filePath, finding.line)
      repo.markCommentPosted(findingId, threadId)
      repo.recomputeReviewStatus(pr.id)
      // Posting a comment puts me on the PR as an optional reviewer.
      void ensureSelfReviewer(pr.id)
      // Track the posted comment at the PR level so its thread status and
      // conversation survive future re-reviews (which replace findings).
      if (threadId != null) {
        repo.recordPostedComment({
          prId: pr.id,
          threadId,
          findingPublicId: finding.publicId,
          findingTitle: finding.title,
          bucket: finding.bucket,
          commentText: body
        })
      }
      logger.info(`posted comment for ${finding.publicId} (thread ${threadId ?? 'n/a'})`)
      return ok(null)
    } catch (e) {
      logger.error(`failed to post comment for finding ${findingId}`, {
        error: (e as Error).message
      })
      return fail(e)
    } finally {
      postingFindings.delete(findingId)
    }
  })

  // ---- diagnostics ----
  ipcMain.handle(IPC.logsOpen, async (): Promise<IpcResult<null>> => {
    try {
      await openLogs()
      return ok(null)
    } catch (e) {
      return fail(e)
    }
  })
}

// Build a windowed diff around a finding's line, comparing the base and head
// versions of the file. Falls back to plain context when the file is unchanged.
const DIFF_CONTEXT = 6

interface AnchoredLine {
  kind: 'add' | 'del' | 'ctx'
  text: string
  oldLine: number | null
  newLine: number | null
  anchor: number
}

function buildDiffSnippet(
  filePath: string,
  before: string,
  after: string,
  targetLine: number | null
): CodeSnippet {
  const target = targetLine && targetLine > 0 ? targetLine : null
  const changed = before !== after
  const entries: AnchoredLine[] = []
  let oldNum = 0
  let newNum = 0

  if (!changed) {
    const lines = after.split(/\r?\n/)
    for (const line of lines) {
      oldNum++
      newNum++
      entries.push({ kind: 'ctx', text: line, oldLine: newNum, newLine: newNum, anchor: newNum })
    }
  } else {
    for (const part of diffLines(before, after)) {
      const partLines = part.value.split('\n')
      if (partLines.length && partLines[partLines.length - 1] === '') partLines.pop()
      for (const line of partLines) {
        if (part.added) {
          newNum++
          entries.push({ kind: 'add', text: line, oldLine: null, newLine: newNum, anchor: newNum })
        } else if (part.removed) {
          oldNum++
          entries.push({
            kind: 'del',
            text: line,
            oldLine: oldNum,
            newLine: null,
            anchor: newNum + 1
          })
        } else {
          oldNum++
          newNum++
          entries.push({
            kind: 'ctx',
            text: line,
            oldLine: oldNum,
            newLine: newNum,
            anchor: newNum
          })
        }
      }
    }
  }

  let selected: AnchoredLine[]
  if (target) {
    const lo = target - DIFF_CONTEXT
    const hi = target + DIFF_CONTEXT
    selected = entries.filter((e) => e.anchor >= lo && e.anchor <= hi)
    if (selected.length === 0) selected = entries.slice(0, DIFF_CONTEXT * 2 + 1)
  } else {
    selected = entries.slice(0, 40)
  }

  return {
    filePath,
    targetLine: target,
    isDiff: changed,
    lines: selected.map(({ kind, text, oldLine, newLine }) => ({ kind, text, oldLine, newLine }))
  }
}

// Build a full-file diff, collapsing long unchanged runs into "gap" markers.
const FILE_DIFF_CONTEXT = 3

function buildFileDiff(path: string, before: string, after: string): FileDiff {
  const entries: AnchoredLine[] = []
  let oldNum = 0
  let newNum = 0
  let added = 0
  let removed = 0

  if (before === after) {
    // Unchanged content (e.g. rename with no edits) — show nothing but the file.
    return { path, lines: [], added: 0, removed: 0 }
  }

  for (const part of diffLines(before, after)) {
    const partLines = part.value.split('\n')
    if (partLines.length && partLines[partLines.length - 1] === '') partLines.pop()
    for (const line of partLines) {
      if (part.added) {
        newNum++
        added++
        entries.push({ kind: 'add', text: line, oldLine: null, newLine: newNum, anchor: newNum })
      } else if (part.removed) {
        oldNum++
        removed++
        entries.push({
          kind: 'del',
          text: line,
          oldLine: oldNum,
          newLine: null,
          anchor: newNum + 1
        })
      } else {
        oldNum++
        newNum++
        entries.push({ kind: 'ctx', text: line, oldLine: oldNum, newLine: newNum, anchor: newNum })
      }
    }
  }

  // Keep context lines near changes; collapse the rest.
  const keep = new Array(entries.length).fill(false)
  entries.forEach((e, i) => {
    if (e.kind !== 'ctx') {
      for (let j = i - FILE_DIFF_CONTEXT; j <= i + FILE_DIFF_CONTEXT; j++) {
        if (j >= 0 && j < entries.length) keep[j] = true
      }
    }
  })

  const lines: FileDiff['lines'] = []
  let hidden = 0
  const flushGap = (): void => {
    if (hidden > 0) {
      lines.push({
        kind: 'gap',
        text: `⋯ ${hidden} unchanged line${hidden === 1 ? '' : 's'}`,
        oldLine: null,
        newLine: null
      })
      hidden = 0
    }
  }
  entries.forEach((e, i) => {
    if (keep[i]) {
      flushGap()
      lines.push({ kind: e.kind, text: e.text, oldLine: e.oldLine, newLine: e.newLine })
    } else {
      hidden++
    }
  })
  flushGap()

  return { path, lines, added, removed }
}

import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '../shared/ipc'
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
  ReviewStatus,
  ReviewSummary,
  Settings,
  Skill,
  SkillInstructions
} from '../shared/types'

export interface ReviewProgress {
  prId: number
  message: string
}

export interface ReviewDone {
  prId: number
  status: 'reviewed' | 'error'
}

export interface LoginStatus {
  status: 'success' | 'error'
  error?: string
}

const api = {
  // settings
  getSettings: (): Promise<IpcResult<Settings>> => ipcRenderer.invoke(IPC.settingsGet),
  listGitHubRepositories: (
    token: string,
    includeOrganizations: boolean
  ): Promise<IpcResult<string[]>> =>
    ipcRenderer.invoke(IPC.githubRepositories, token, includeOrganizations),
  saveSettings: (partial: Partial<Pick<Settings, 'model'>>): Promise<IpcResult<Settings>> =>
    ipcRenderer.invoke(IPC.settingsSave, partial),
  saveRepositoryProfile: (
    profileId: string | null,
    input: RepositoryProfileInput
  ): Promise<IpcResult<Settings>> =>
    ipcRenderer.invoke(IPC.repositoryProfileSave, profileId, input),
  selectRepositoryProfile: (profileId: string): Promise<IpcResult<Settings>> =>
    ipcRenderer.invoke(IPC.repositoryProfileSelect, profileId),
  deleteRepositoryProfile: (profileId: string): Promise<IpcResult<Settings>> =>
    ipcRenderer.invoke(IPC.repositoryProfileDelete, profileId),
  chooseRepositoryCheckout: (
    repository: Pick<RepositoryProfileInput, 'provider' | 'adoOrg' | 'adoProject' | 'adoRepo'>
  ): Promise<IpcResult<string | null>> =>
    ipcRenderer.invoke(IPC.repositoryChooseCheckout, repository),
  detectIdentity: (profileId: string, organization: string): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.detectIdentity, profileId, organization),
  getOpenCodeStatus: (): Promise<IpcResult<OpenCodeStatus>> =>
    ipcRenderer.invoke(IPC.openCodeStatus),
  detectOpenCode: (): Promise<IpcResult<OpenCodeStatus>> => ipcRenderer.invoke(IPC.openCodeDetect),
  chooseOpenCode: (): Promise<IpcResult<OpenCodeStatus>> => ipcRenderer.invoke(IPC.openCodeChoose),
  clearOpenCode: (): Promise<IpcResult<OpenCodeStatus>> => ipcRenderer.invoke(IPC.openCodeClear),

  // copilot
  copilotStartLogin: (): Promise<IpcResult<DeviceCodeInfo>> =>
    ipcRenderer.invoke(IPC.copilotStartLogin),
  copilotCancelLogin: (): Promise<IpcResult<null>> => ipcRenderer.invoke(IPC.copilotCancelLogin),
  copilotSignOut: (): Promise<IpcResult<Settings>> => ipcRenderer.invoke(IPC.copilotSignOut),
  copilotListModels: (): Promise<IpcResult<CopilotModel[]>> =>
    ipcRenderer.invoke(IPC.copilotListModels),
  onLoginStatus: (cb: (s: LoginStatus) => void): (() => void) => {
    const handler = (_e: unknown, payload: LoginStatus): void => cb(payload)
    ipcRenderer.on(IPC.copilotLoginStatus, handler)
    return () => ipcRenderer.removeListener(IPC.copilotLoginStatus, handler)
  },

  // skills
  listSkills: (): Promise<IpcResult<Skill[]>> => ipcRenderer.invoke(IPC.skillList),
  getSkillInstructions: (skillId: string): Promise<IpcResult<SkillInstructions>> =>
    ipcRenderer.invoke(IPC.skillGetInstructions, skillId),
  saveSkillInstructions: (
    skillId: string,
    instructions: string
  ): Promise<IpcResult<SkillInstructions>> =>
    ipcRenderer.invoke(IPC.skillSaveInstructions, skillId, instructions),
  importSkill: (): Promise<IpcResult<Skill>> => ipcRenderer.invoke(IPC.skillImport),
  importSkillFromGit: (spec: string): Promise<IpcResult<Skill>> =>
    ipcRenderer.invoke(IPC.skillImportGit, spec),
  openSkillsFolder: (): Promise<IpcResult<null>> => ipcRenderer.invoke(IPC.skillOpenFolder),
  removeSkill: (skillId: string): Promise<IpcResult<Skill[]>> =>
    ipcRenderer.invoke(IPC.skillRemove, skillId),

  // pull requests
  listPullRequests: (): Promise<IpcResult<PullRequest[]>> => ipcRenderer.invoke(IPC.prList),
  listCachedPullRequests: (): Promise<IpcResult<PullRequest[]>> =>
    ipcRenderer.invoke(IPC.prListCached),
  getPullRequest: (prId: number): Promise<IpcResult<PullRequest | null>> =>
    ipcRenderer.invoke(IPC.prGet, prId),
  refreshPullRequest: (prId: number): Promise<IpcResult<PullRequest | null>> =>
    ipcRenderer.invoke(IPC.prRefresh, prId),
  changeGitHubState: (
    prId: number,
    head: string,
    action: GitHubPrAction
  ): Promise<IpcResult<PullRequest>> => ipcRenderer.invoke(IPC.prGitHubState, prId, head, action),
  listClosedGitHubPrs: (): Promise<IpcResult<PullRequest[]>> =>
    ipcRenderer.invoke(IPC.prGitHubClosed),
  getReview: (prId: number): Promise<IpcResult<Review | null>> =>
    ipcRenderer.invoke(IPC.prGetReview, prId),
  setReviewStatus: (prId: number, status: ReviewStatus): Promise<IpcResult<PullRequest | null>> =>
    ipcRenderer.invoke(IPC.prSetReviewStatus, prId, status),
  getAdoDetails: (prId: number): Promise<IpcResult<PrAdoDetails | null>> =>
    ipcRenderer.invoke(IPC.prGetAdoDetails, prId),
  setVote: (prId: number, vote: number): Promise<IpcResult<PrAdoDetails | null>> =>
    ipcRenderer.invoke(IPC.prSetVote, prId, vote),
  setReviewQueued: (prId: number, ids: number[], queued: boolean): Promise<IpcResult<null>> =>
    ipcRenderer.invoke(IPC.prSetReviewQueued, prId, ids, queued),
  pendingGitHubReview: (prId: number): Promise<IpcResult<PendingGitHubReview | null>> =>
    ipcRenderer.invoke(IPC.prPendingGitHubReview, prId),
  submitGitHubReview: (
    prId: number,
    head: string,
    event: GitHubReviewEvent,
    body: string,
    drafts: GitHubReviewDraft[],
    pending: PendingGitHubReview | null
  ): Promise<IpcResult<GitHubReviewResult>> =>
    ipcRenderer.invoke(IPC.prSubmitGitHubReview, prId, head, event, body, drafts, pending),
  setAdoStatus: (
    prId: number,
    status: 'active' | 'abandoned'
  ): Promise<IpcResult<PrAdoDetails | null>> =>
    ipcRenderer.invoke(IPC.prSetAdoStatus, prId, status),
  setDraft: (prId: number, isDraft: boolean): Promise<IpcResult<PrAdoDetails | null>> =>
    ipcRenderer.invoke(IPC.prSetDraft, prId, isDraft),
  getPostedComments: (prId: number): Promise<IpcResult<PostedComment[]>> =>
    ipcRenderer.invoke(IPC.prGetPostedComments, prId),
  explainPrDescription: (prId: number, model?: string): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.prExplainDescription, prId, model),
  explainFileChange: (prId: number, path: string, model?: string): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.prExplainFileChange, prId, path, model),
  refreshComments: (prId: number): Promise<IpcResult<Review | null>> =>
    ipcRenderer.invoke(IPC.prRefreshComments, prId),
  getPrComments: (prId: number): Promise<IpcResult<PrCommentThread[]>> =>
    ipcRenderer.invoke(IPC.prGetAdoComments, prId),
  explainPrComment: (
    prId: number,
    filePath: string | null,
    line: number | null,
    commentText: string,
    model?: string
  ): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.prExplainAdoComment, prId, filePath, line, commentText, model),
  getCodeSnippet: (
    prId: number,
    filePath: string,
    line: number | null
  ): Promise<IpcResult<CodeSnippet | null>> =>
    ipcRenderer.invoke(IPC.prGetCodeSnippet, prId, filePath, line),
  replyToPrComment: (
    prId: number,
    threadId: PrThreadId,
    content: string
  ): Promise<IpcResult<PrCommentThread[]>> =>
    ipcRenderer.invoke(IPC.prReplyToComment, prId, threadId, content),
  setGitHubThreadStatus: (
    prId: number,
    threadId: PrThreadId,
    status: 'fixed' | 'active'
  ): Promise<IpcResult<null>> =>
    ipcRenderer.invoke(IPC.prSetGitHubThreadStatus, prId, threadId, status),
  getReviewHistory: (prId: number): Promise<IpcResult<ReviewSummary[]>> =>
    ipcRenderer.invoke(IPC.prGetReviewHistory, prId),
  getChangedFiles: (prId: number): Promise<IpcResult<ChangedFile[]>> =>
    ipcRenderer.invoke(IPC.prGetChangedFiles, prId),
  getFileDiff: (prId: number, path: string): Promise<IpcResult<FileDiff>> =>
    ipcRenderer.invoke(IPC.prGetFileDiff, prId, path),
  fetchImage: (url: string): Promise<IpcResult<string | null>> =>
    ipcRenderer.invoke(IPC.prFetchImage, url),
  reviewPullRequest: (
    prId: number,
    model?: string,
    skillId?: string,
    depth?: ReviewDepth,
    scope?: ReviewScope
  ): Promise<IpcResult<Review>> =>
    ipcRenderer.invoke(IPC.prReview, prId, model, skillId, depth, scope),
  reviewPullRequestPanel: (
    prId: number,
    models: string[],
    skillId?: string,
    depth?: ReviewDepth,
    scope?: ReviewScope
  ): Promise<IpcResult<Review>> =>
    ipcRenderer.invoke(IPC.prReviewPanel, prId, models, skillId, depth, scope),
  onReviewProgress: (cb: (p: ReviewProgress) => void): (() => void) => {
    const handler = (_e: unknown, payload: ReviewProgress): void => cb(payload)
    ipcRenderer.on(IPC.prReviewProgress, handler)
    return () => ipcRenderer.removeListener(IPC.prReviewProgress, handler)
  },
  onExplainProgress: (cb: (p: ReviewProgress) => void): (() => void) => {
    const handler = (_e: unknown, payload: ReviewProgress): void => cb(payload)
    ipcRenderer.on(IPC.prExplainProgress, handler)
    return () => ipcRenderer.removeListener(IPC.prExplainProgress, handler)
  },
  onReviewDone: (cb: (p: ReviewDone) => void): (() => void) => {
    const handler = (_e: unknown, payload: ReviewDone): void => cb(payload)
    ipcRenderer.on(IPC.prReviewDone, handler)
    return () => ipcRenderer.removeListener(IPC.prReviewDone, handler)
  },

  // findings
  setFindingStatus: (findingId: number, status: FindingStatus): Promise<IpcResult<null>> =>
    ipcRenderer.invoke(IPC.findingSetStatus, findingId, status),
  explainFinding: (findingId: number, model?: string): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.findingExplain, findingId, model),
  getFindingCode: (findingId: number): Promise<IpcResult<CodeSnippet | null>> =>
    ipcRenderer.invoke(IPC.findingGetCode, findingId),
  locateFindingLines: (prId: number, head: string): Promise<IpcResult<FindingLocation[]>> =>
    ipcRenderer.invoke(IPC.prLocateFindingLines, prId, head),
  locateFindingLine: (findingId: number, line: number, head: string): Promise<IpcResult<number>> =>
    ipcRenderer.invoke(IPC.findingLocateLine, findingId, line, head),
  draftComment: (findingId: number, model?: string): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.findingDraftComment, findingId, model),
  draftFollowUpReply: (prId: number, runId: number, threadId: number): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.prDraftFollowUpReply, prId, runId, threadId),
  refineComment: (
    findingId: number,
    instruction: string,
    model?: string
  ): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.findingRefineComment, findingId, instruction, model),
  updateComment: (findingId: number, text: string): Promise<IpcResult<null>> =>
    ipcRenderer.invoke(IPC.findingUpdateComment, findingId, text),
  postComment: (findingId: number): Promise<IpcResult<null>> =>
    ipcRenderer.invoke(IPC.findingPostComment, findingId),
  setThreadStatus: (findingId: number, status: string): Promise<IpcResult<Review | null>> =>
    ipcRenderer.invoke(IPC.findingSetThreadStatus, findingId, status),
  commentAndResolveFinding: (
    findingId: number,
    content: string
  ): Promise<IpcResult<FindingThreadResolutionResult>> =>
    ipcRenderer.invoke(IPC.findingCommentAndResolve, findingId, content),
  resolveVerified: (prId: number, runId: number, findingIds: number[]): Promise<IpcResult<null>> =>
    ipcRenderer.invoke(IPC.prResolveVerified, prId, runId, findingIds),
  chatAboutPr: (
    prId: number,
    message: string,
    model?: string,
    findingId?: number
  ): Promise<IpcResult<string>> => ipcRenderer.invoke(IPC.prChat, prId, message, model, findingId),
  createFindingFromChat: (
    prId: number,
    assistantMessage: string,
    model?: string
  ): Promise<IpcResult<Finding>> =>
    ipcRenderer.invoke(IPC.findingCreateFromChat, prId, assistantMessage, model),
  createFindingFromPrComment: (
    prId: number,
    threadId: PrThreadId,
    model?: string
  ): Promise<IpcResult<Finding>> =>
    ipcRenderer.invoke(IPC.findingCreateFromAdoComment, prId, threadId, model),
  getChatHistory: (prId: number): Promise<IpcResult<ChatMessage[]>> =>
    ipcRenderer.invoke(IPC.prChatHistory, prId),
  clearChat: (prId: number): Promise<IpcResult<null>> => ipcRenderer.invoke(IPC.prChatClear, prId),
  getOpenCodeHandoffs: (prId: number): Promise<IpcResult<OpenCodeHandoff[]>> =>
    ipcRenderer.invoke(IPC.prOpenCodeHandoffs, prId),
  startOpenCodeForFinding: (findingId: number): Promise<IpcResult<OpenCodeHandoff>> =>
    ipcRenderer.invoke(IPC.findingOpenCodeStart, findingId),
  reopenOpenCodeForFinding: (findingId: number): Promise<IpcResult<OpenCodeHandoff>> =>
    ipcRenderer.invoke(IPC.findingOpenCodeReopen, findingId),
  syncOpenCodeForFinding: (findingId: number): Promise<IpcResult<OpenCodeSyncResult>> =>
    ipcRenderer.invoke(IPC.findingOpenCodeSync, findingId),
  checkOpenCodeFix: (findingId: number, model?: string): Promise<IpcResult<OpenCodeHandoff>> =>
    ipcRenderer.invoke(IPC.findingOpenCodeCheckFix, findingId, model),
  getOpenCodeResolutionComment: (findingId: number): Promise<IpcResult<string>> =>
    ipcRenderer.invoke(IPC.findingOpenCodeResolutionComment, findingId),
  getOpenCodeCommitPreview: (findingId: number): Promise<IpcResult<OpenCodeCommitPreview>> =>
    ipcRenderer.invoke(IPC.findingOpenCodeCommitPreview, findingId),
  commitOpenCodeToPr: (
    findingId: number,
    commitMessage: string,
    snapshotId: string
  ): Promise<IpcResult<OpenCodeCommitResult>> =>
    ipcRenderer.invoke(IPC.findingOpenCodeCommit, findingId, commitMessage, snapshotId),

  // diagnostics
  openLogs: (): Promise<IpcResult<null>> => ipcRenderer.invoke(IPC.logsOpen)
}

export type PreloadApi = typeof api

contextBridge.exposeInMainWorld('api', api)

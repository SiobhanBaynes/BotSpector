import { Octokit } from '@octokit/rest'
import { isDeepStrictEqual } from 'node:util'
import { parsePatch } from 'diff'
import { unstagedDrafts } from '../../shared/types'
import type {
  ChangedFile,
  FileDiff,
  GitHubReviewDraft,
  GitHubReviewEvent,
  GitHubPrAction,
  GitHubReviewers,
  PendingGitHubReview,
  PrComment,
  PrCommentThread,
  PrThreadId
} from '../../shared/types'
import {
  numberedPatch,
  patchTool,
  validFindingLine,
  type ReviewProvider,
  type FollowUpChanges,
  type ReviewChanges
} from './reviewProvider'

function client(token: string) {
  if (!token.trim()) throw new Error('Enter a GitHub repository token.')
  return new Octokit({ auth: token.trim(), userAgent: 'BotSpector' })
}

export async function listGitHubRepositories(token: string, includeOrganizations = false) {
  const api = client(token)
  const repositories = await api.paginate(
    api.repos.listForAuthenticatedUser,
    {
      affiliation: includeOrganizations ? 'owner,organization_member' : 'owner',
      per_page: 100,
      sort: 'full_name'
    },
    (response) => response.data.map((repo) => repo.full_name)
  )
  return repositories
}

type GitHubPR =
  | Awaited<ReturnType<Octokit['pulls']['list']>>['data'][number]
  | Awaited<ReturnType<Octokit['pulls']['get']>>['data']

type GitHubFile = Awaited<ReturnType<Octokit['pulls']['listFiles']>>['data'][number]

function commentSide(files: GitHubFile[], path: string, line: number | null): 'LEFT' | 'RIGHT' {
  const file = files.find((item) => item.filename === path)
  if (!file) throw new Error(`${path} is not in the current GitHub diff. Nothing was posted.`)
  const side = file.status === 'removed' ? 'LEFT' : 'RIGHT'
  if (line != null && !validFindingLine(githubDiff(file), line)) {
    throw new Error(`Line ${line} is not in the GitHub diff for ${path}. Nothing was posted.`)
  }
  return side
}

interface PendingPage {
  repository: {
    pullRequest: {
      headRefOid: string
      reviews: {
        nodes: {
          id: string
          fullDatabaseId: string
          viewerDidAuthor: boolean
          body: string
          commit: { oid: string } | null
          comments: {
            pageInfo: { hasNextPage: boolean; endCursor: string | null }
            nodes: {
              id: string
              path: string
              body: string
              line: number | null
              originalLine: number | null
              outdated: boolean
              replyTo: { id: string } | null
            }[]
          }
        }[]
      }
    }
  }
}

const PENDING_QUERY = `query PendingReview($owner:String!, $repo:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner, name:$repo) {
    pullRequest(number:$number) {
      headRefOid
      reviews(first:100, states:[PENDING]) {
        nodes {
          id fullDatabaseId viewerDidAuthor body commit { oid }
          comments(first:100, after:$cursor) {
            pageInfo { hasNextPage endCursor }
            nodes { id path body line originalLine outdated replyTo { id } }
          }
        }
      }
    }
  }
}`

interface ReviewThread {
  id: string
  isResolved: boolean
  isOutdated: boolean
  comments: { nodes: { id: string }[] }
}

interface ThreadPage {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: ReviewThread[]
        pageInfo: { hasNextPage: boolean; endCursor: string | null }
      }
    }
  }
}

// REST identifies a conversation by its first comment. GitHub's resolution
// mutations instead require the GraphQL review thread node ID.
const THREAD_QUERY = `query ReviewThreads($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id isResolved isOutdated comments(first: 1) { nodes { id } } }
      }
    }
  }
}`

function githubDiff(file: GitHubFile): FileDiff {
  const { filename: path, additions: added, deletions: removed, patch } = file
  const lines: FileDiff['lines'] = []
  if (!patch) {
    if (file.status === 'renamed' && !added && !removed) return { path, added, removed, lines }
    return {
      path,
      added,
      removed,
      lines,
      unavailable: 'GitHub supplied no text diff. The file may be empty, binary or too large.'
    }
  }
  let additions = 0
  let deletions = 0
  for (const { hunks } of parsePatch(patch)) {
    for (const hunk of hunks) {
      let oldLine = hunk.oldStart
      let newLine = hunk.newStart
      if (lines.length) lines.push({ kind: 'gap', text: '⋯', oldLine: null, newLine: null })
      for (const line of hunk.lines) {
        const text = line.slice(1)
        if (line.startsWith('+')) {
          additions++
          lines.push({ kind: 'add', text, oldLine: null, newLine: newLine++ })
        } else if (line.startsWith('-')) {
          deletions++
          lines.push({ kind: 'del', text, oldLine: oldLine++, newLine: null })
        } else if (line.startsWith(' ')) {
          lines.push({ kind: 'ctx', text, oldLine: oldLine++, newLine: newLine++ })
        }
      }
    }
  }
  if (additions !== added || deletions !== removed) {
    return {
      path,
      added,
      removed,
      lines: [],
      unavailable:
        'GitHub returned an incomplete diff. Open the PR on GitHub to see the full change.'
    }
  }
  return { path, added, removed, lines, ...(file.status === 'removed' ? { leftSide: true } : {}) }
}

function githubChanges(files: GitHubFile[]): ReviewChanges {
  const byPath = new Map(files.map((file) => [file.filename, file]))
  return {
    paths: [...byPath.keys()],
    async getDiff(path) {
      const file = byPath.get(path.replace(/^\/+/, ''))
      if (!file) throw new Error(`${path} is not in the GitHub diff.`)
      return githubDiff(file)
    }
  }
}

function comment(item: {
  user: { login: string } | null
  body?: string | null
  created_at: string
}): PrComment {
  return {
    author: item.user?.login ?? 'Deleted user',
    content: item.body ?? '',
    date: item.created_at
  }
}

function generalComment(item: Parameters<typeof comment>[0] & { id: number }): PrCommentThread {
  return {
    id: `general:${item.id}`,
    filePath: null,
    line: null,
    status: null,
    comments: [comment(item)]
  }
}

function mapPullRequest(pr: GitHubPR) {
  return {
    adoPrId: pr.number,
    title: pr.title,
    description: pr.body ?? '',
    author: pr.user?.login ?? 'Unknown',
    status: pr.state === 'open' ? 'active' : pr.merged_at ? 'completed' : 'closed',
    url: pr.html_url,
    sourceBranch: pr.head.ref,
    targetBranch: pr.base.ref,
    headCommit: pr.head.sha,
    updatedAt: pr.updated_at,
    isDraft: !!pr.draft,
    requested: [
      ...(pr.requested_reviewers ?? []).map((user) => user.login),
      ...(pr.requested_teams ?? []).map((team) => `@${team.slug}`)
    ],
    approvals: 0,
    reviewerCount: 0
  }
}

export function githubRepository(token: string, owner: string, repo: string) {
  if (!/^[a-z\d-]+$/i.test(owner) || !/^[\w.-]+$/.test(repo) || /^\.+$/.test(repo)) {
    throw new Error('Enter a valid GitHub owner and repository name.')
  }
  const api = client(token)
  const repository = { owner, repo }
  const get = async (pull_number: number) =>
    (await api.pulls.get({ ...repository, pull_number })).data

  async function snapshot(pull_number: number, expectedHead?: string) {
    const pr = await get(pull_number)
    const files = await api.paginate(api.pulls.listFiles, {
      ...repository,
      pull_number,
      per_page: 100
    })
    const latest = await get(pull_number)
    if (
      (expectedHead && pr.head.sha !== expectedHead) ||
      latest.head.sha !== pr.head.sha ||
      latest.base.sha !== pr.base.sha
    ) {
      throw new Error('The GitHub PR changed while loading. Refresh and try again.')
    }
    if (files.length !== pr.changed_files)
      throw new Error('GitHub returned an incomplete list of changed files.')
    return { pr, files }
  }

  async function readFile(path: string, ref: string) {
    if (!ref || !path || path.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error('Use a repository-relative file path from the PR.')
    }
    const { data } = await api.repos.getContent({ ...repository, path, ref })
    if (!('content' in data) || data.encoding !== 'base64') {
      throw new Error(`GitHub did not return inline file content for ${path}.`)
    }
    const content = Buffer.from(data.content, 'base64')
    if (content.includes(0)) throw new Error(`Cannot display binary file: ${path}.`)
    return content.toString('utf8')
  }

  async function threadIndex(number: number) {
    const index = new Map<string, ReviewThread>()
    let cursor: string | null = null
    for (;;) {
      const data: ThreadPage = await api.graphql<ThreadPage>(THREAD_QUERY, {
        ...repository,
        number,
        cursor
      })
      const { nodes, pageInfo } = data.repository.pullRequest.reviewThreads
      for (const thread of nodes) {
        const root = thread.comments.nodes[0]
        if (root) index.set(root.id, thread)
      }
      if (!pageInfo.hasNextPage) return index
      if (!pageInfo.endCursor || pageInfo.endCursor === cursor)
        throw new Error('GitHub returned an incomplete thread list.')
      cursor = pageInfo.endCursor
    }
  }

  async function pendingReview(
    number: number,
    expectedHead?: string
  ): Promise<PendingGitHubReview | null> {
    let cursor: string | null = null
    let pending: PendingGitHubReview | null = null
    for (;;) {
      const data: PendingPage = await api.graphql<PendingPage>(PENDING_QUERY, {
        ...repository,
        number,
        cursor
      })
      const pr = data.repository.pullRequest
      if (expectedHead && pr.headRefOid !== expectedHead)
        throw new Error('The PR changed. Refresh before submitting.')
      const review = pr.reviews.nodes.find((r) => r.viewerDidAuthor)
      if (!review && !pending) return null
      if (!review || (pending && pending.id !== review.id))
        throw new Error('The pending review changed. Reload the review.')
      const reviewId = Number(review.fullDatabaseId)
      if (!Number.isSafeInteger(reviewId) || reviewId <= 0)
        throw new Error('GitHub did not return a valid pending review ID.')
      pending ??= {
        id: review.id,
        reviewId,
        body: review.body,
        commit: review.commit?.oid ?? null,
        comments: []
      }
      for (const c of review.comments.nodes) {
        pending.comments.push({
          id: c.id,
          path: c.path,
          body: c.body,
          line: c.line ?? c.originalLine,
          outdated: c.outdated,
          reply: !!c.replyTo
        })
      }
      const { pageInfo } = review.comments
      if (!pageInfo.hasNextPage) return pending
      if (!pageInfo.endCursor || pageInfo.endCursor === cursor)
        throw new Error('GitHub returned an incomplete pending review.')
      cursor = pageInfo.endCursor
    }
  }

  async function setThreadStatus(number: number, commentId: number, status: string) {
    if (status !== 'active' && status !== 'fixed')
      throw new Error('Choose Active or Resolved for a GitHub conversation.')
    const { data: root } = await api.pulls.getReviewComment({
      ...repository,
      comment_id: commentId
    })
    const thread = (await threadIndex(number)).get(root.node_id)
    if (!thread) throw new Error('GitHub review thread not found on this pull request.')
    const resolved = status === 'fixed'
    if (thread.isResolved === resolved) return
    const action = resolved ? 'resolveReviewThread' : 'unresolveReviewThread'
    const result = await api.graphql<{ update: { thread: { isResolved: boolean } } }>(
      `mutation UpdateThread($id: ID!) {
        update: ${action}(input: {threadId: $id}) { thread { isResolved } }
      }`,
      { id: thread.id }
    )
    if (result.update.thread.isResolved !== resolved)
      throw new Error('GitHub did not confirm the thread status change.')
  }

  async function inlineThreads(pull_number: number, byReview?: Map<number, PrThreadId[]>) {
    const inline = await api.paginate(api.pulls.listReviewComments, {
      ...repository,
      pull_number,
      per_page: 100
    })
    const roots = new Map<number, PrCommentThread>()
    if (!inline.length) return roots
    const index = await threadIndex(pull_number)
    for (const item of inline) {
      if (item.in_reply_to_id != null) continue
      const state = index.get(item.node_id)
      if (byReview && item.pull_request_review_id != null) {
        const ids = byReview.get(item.pull_request_review_id) ?? []
        ids.push(`inline:${item.id}`)
        byReview.set(item.pull_request_review_id, ids)
      }
      roots.set(item.id, {
        id: `inline:${item.id}`,
        status: state ? (state.isResolved ? 'fixed' : 'active') : null,
        filePath: item.path,
        line: item.line ?? item.original_line ?? null,
        leftSide: item.side === 'LEFT',
        outdated: state?.isOutdated ?? (item.line == null && item.original_line != null),
        comments: [comment(item)]
      })
    }
    for (const item of inline) {
      if (item.in_reply_to_id == null) continue
      const root = roots.get(item.in_reply_to_id)
      if (!root)
        throw new Error(
          'GitHub returned a reply without its original comment. Refresh the conversation.'
        )
      root.comments.push(comment(item))
    }
    return roots
  }

  async function comments(pull_number: number): Promise<PrCommentThread[]> {
    const params = { ...repository, pull_number, per_page: 100 }
    const byReview = new Map<number, PrThreadId[]>()
    const [general, reviews, roots] = await Promise.all([
      api.paginate(api.issues.listComments, {
        ...repository,
        issue_number: pull_number,
        per_page: 100
      }),
      api.paginate(api.pulls.listReviews, params),
      inlineThreads(pull_number, byReview)
    ])
    const threads = general.map(generalComment)
    for (const review of reviews) {
      const state = review.state
      if (state === 'PENDING') continue
      const threadIds = byReview.get(review.id) ?? []
      // GitHub also creates a summary-less COMMENTED review for a standalone comment.
      const decision =
        state === 'APPROVED' || state === 'CHANGES_REQUESTED' || state === 'DISMISSED'
      if (!decision && !review.body?.trim() && threadIds.length < 2) continue
      threads.push({
        id: `review:${review.id}`,
        githubReview: { state: decision ? state : 'COMMENTED', threadIds },
        status: null,
        filePath: null,
        line: null,
        comments: [
          {
            author: review.user?.login ?? 'Deleted user',
            content: review.body ?? '',
            date: review.submitted_at ?? null
          }
        ]
      })
    }
    threads.push(...roots.values())
    return threads.sort((a, b) =>
      (a.comments[0].date ?? '').localeCompare(b.comments[0].date ?? '')
    )
  }

  async function reply(pull_number: number, id: PrThreadId, body: string) {
    if (!body.trim()) throw new Error('Reply is empty')
    // Verify the target before writing. Use the POST response so a failed
    // refresh cannot prompt the user to post the same message twice.
    const threads = await comments(pull_number)
    const target = threads.find((thread) => thread.id === id)
    if (!target || typeof id !== 'string')
      throw new Error('GitHub comment not found on this pull request.')
    try {
      if (id.startsWith('inline:')) {
        const { data } = await api.pulls.createReplyForReviewComment({
          ...repository,
          pull_number,
          comment_id: Number(id.slice('inline:'.length)),
          body
        })
        target.comments.push(comment(data))
      } else {
        const { data } = await api.issues.createComment({
          ...repository,
          issue_number: pull_number,
          body
        })
        threads.push(generalComment(data))
      }
    } catch (error) {
      if (error instanceof Error && 'status' in error && error.status === 403) {
        throw new Error(
          `GitHub denied posting. Check repository access and the token's Pull requests: Read and write permission. ${error.message}`
        )
      }
      throw error
    }
    return threads
  }

  return {
    comments,
    async reviewActivity(number: number, requested: string[], viewer: string) {
      const [reviews, threads] = await Promise.all([
        api.paginate(api.pulls.listReviews, { ...repository, pull_number: number, per_page: 100 }),
        threadIndex(number)
      ])
      const latest = new Map<string, GitHubReviewers['decisions'][number]>()
      // GitHub lists reviews chronologically. A comment doesn't revoke an earlier decision.
      for (const { user, state } of reviews) {
        if (!user) continue
        const key = user.login.toLowerCase()
        if (state === 'DISMISSED') latest.delete(key)
        if (
          state === 'APPROVED' ||
          state === 'CHANGES_REQUESTED' ||
          (state === 'COMMENTED' && !latest.has(key))
        )
          latest.set(key, { login: user.login, state })
      }
      const decisions = [...latest.values()]
      const myState = latest.get(viewer.toLowerCase())?.state
      const requestedAgain = requested.some((login) => login.toLowerCase() === viewer.toLowerCase())
      return {
        githubReviewers: { requested, decisions },
        approvals: decisions.filter((d) => d.state === 'APPROVED').length,
        reviewerCount: decisions.filter((d) => d.state !== 'COMMENTED').length,
        myVote: requestedAgain
          ? 0
          : myState === 'APPROVED'
            ? 10
            : myState === 'CHANGES_REQUESTED'
              ? -10
              : 0,
        commentCount: threads.size,
        unresolvedCommentCount: [...threads.values()].filter((thread) => !thread.isResolved).length
      }
    },
    async changeState(pull_number: number, head: string, action: GitHubPrAction) {
      const pr = await get(pull_number)
      if (
        !['draft', 'ready', 'close', 'reopen'].includes(action) ||
        pr.merged_at ||
        pr.head.sha !== head ||
        pr.state !== (action === 'reopen' ? 'closed' : 'open') ||
        (action === 'draft' && pr.draft) ||
        (action === 'ready' && !pr.draft)
      )
        throw new Error(
          'This GitHub PR changed or the action is unavailable. Refresh before trying again.'
        )
      if (action === 'close' || action === 'reopen') {
        const state = action === 'close' ? 'closed' : 'open'
        const { data } = await api.pulls.update({ ...repository, pull_number, state })
        if (data.state !== state)
          throw new Error('GitHub did not confirm the PR status. Refresh to check it.')
        return mapPullRequest(data)
      }
      const draft = action === 'draft'
      const mutation = draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview'
      const result = await api.graphql<{ update: { pullRequest: { isDraft: boolean } } }>(
        `mutation ChangeDraft($id:ID!){ update:${mutation}(input:{pullRequestId:$id}){pullRequest{isDraft}} }`,
        { id: pr.node_id }
      )
      if (result.update.pullRequest.isDraft !== draft)
        throw new Error('GitHub did not confirm the draft change. Refresh to check it.')
      return mapPullRequest({ ...pr, draft })
    },
    reply,
    readFile,
    setThreadStatus,
    pendingReview,
    async followUp(number: number, base: string, head: string): Promise<FollowUpChanges> {
      const { files } = await snapshot(number, head)
      let delta: GitHubFile[] = []
      if (base !== head) {
        const { data } = await api.repos.compareCommitsWithBasehead({
          ...repository,
          basehead: `${base}...${head}`,
          per_page: 1
        })
        // GitHub returns at most 300 files and compares from the merge base after a force push.
        if (data.merge_base_commit.sha !== base || !data.files || data.files.length >= 300)
          throw new Error(
            'GitHub cannot provide a complete comparison with the last review. Run a full review.'
          )
        delta = data.files
      }
      return {
        current: githubChanges(files),
        delta: githubChanges(delta),
        readFile: (path) => readFile(path.replace(/^\/+/, ''), head)
      }
    },
    async assertPublishTarget(number: number, branch: string, head: string) {
      const pr = await get(number)
      if (pr.head.repo?.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase())
        throw new Error(
          'Cannot publish to a fork or deleted source repository. The fix remains in your local worktree.'
        )
      if (pr.state !== 'open' || pr.head.ref !== branch || pr.head.sha !== head)
        throw new Error(
          'The GitHub PR changed. Refresh it and check the source branch before publishing.'
        )
    },
    async replyAndResolve(number: number, id: number, text: string) {
      await reply(number, `inline:${id}`, text)
      try {
        await setThreadStatus(number, id, 'fixed')
        return { resolved: true, warning: null }
      } catch (error) {
        return {
          resolved: false,
          warning: `Reply posted. GitHub could not resolve the thread. Use Resolve without replying again. ${error instanceof Error ? error.message : String(error)}`
        }
      }
    },
    async submitReview(
      pull_number: number,
      head: string,
      event: GitHubReviewEvent,
      body: string,
      drafts: GitHubReviewDraft[] = [],
      confirmed: PendingGitHubReview | null = null
    ) {
      if (!['COMMENT', 'APPROVE', 'REQUEST_CHANGES'].includes(event)) {
        throw new Error('Choose a valid GitHub review action.')
      }
      if (event !== 'APPROVE' && !body.trim()) throw new Error('Enter a GitHub review message.')
      const { pr, files } = drafts.length
        ? await snapshot(pull_number, head)
        : { pr: await get(pull_number), files: [] }
      if (!head || pr.head.sha !== head)
        throw new Error('The PR changed. Refresh and review the new commit before submitting.')
      if (pr.state !== 'open') throw new Error('This GitHub pull request is no longer open.')
      if (event !== 'COMMENT') {
        if (pr.draft) throw new Error('This pull request is still a draft.')
        const { data: viewer } = await api.users.getAuthenticated()
        if (pr.user?.login.toLowerCase() === viewer.login.toLowerCase()) {
          throw new Error('GitHub only allows comments on your own pull requests.')
        }
      }
      const comments = drafts.map(({ path, line, body }) => {
        if (!Number.isInteger(line) || line < 1 || !body.trim())
          throw new Error('Choose a saved comment with a line number.')
        return { path, line, body, side: commentSide(files, path, line) }
      })
      const pending = await pendingReview(pull_number, head)
      if (!isDeepStrictEqual(pending, confirmed)) {
        throw new Error(
          'Your pending GitHub review changed. Reload it and check the comments before submitting.'
        )
      }
      if (pending) {
        if (event === 'APPROVE' && pending.commit !== head) {
          throw new Error(
            'This pending review started on another commit. Finish it before approving the latest changes.'
          )
        }
        const additions = unstagedDrafts(comments, pending)
        try {
          const staged = new Set<string>()
          for (const comment of additions) {
            const result = await api.graphql<{
              addPullRequestReviewThread: { thread: { comments: { nodes: { id: string }[] } } }
            }>(
              `mutation AddPendingThread($input:AddPullRequestReviewThreadInput!) {
                addPullRequestReviewThread(input:$input) { thread { comments(first:1) { nodes { id } } } }
              }`,
              { input: { pullRequestReviewId: pending.id, ...comment } }
            )
            const id = result.addPullRequestReviewThread.thread.comments.nodes[0]?.id
            if (!id) throw new Error('GitHub did not confirm the pending comment.')
            staged.add(id)
          }
          if (additions.length) {
            // Never publish edits or extra comments made elsewhere since confirmation.
            const latest = await pendingReview(pull_number, head)
            if (
              !latest ||
              latest.comments.length !== pending.comments.length + additions.length ||
              !isDeepStrictEqual(
                { ...latest, comments: latest.comments.filter((c) => !staged.has(c.id)) },
                pending
              ) ||
              unstagedDrafts(comments, latest).length
            ) {
              throw new Error('The pending review changed while adding comments.')
            }
          }
        } catch (error) {
          throw new Error(
            `Review not submitted. Some comments may already be pending on GitHub. Reload the review before retrying. ${error instanceof Error ? error.message : String(error)}`
          )
        }
        const { data } = await api.pulls.submitReview({
          ...repository,
          pull_number,
          review_id: pending.reviewId,
          event,
          body: body.trim() || undefined
        })
        return { url: data.html_url, reviewId: data.id }
      }
      const { data } = await api.pulls.createReview({
        ...repository,
        pull_number,
        commit_id: head,
        event,
        body: body.trim() || undefined,
        comments: comments.length ? comments : undefined
      })
      return { url: data.html_url, reviewId: data.id }
    },
    async reviewThreads(pull_number: number, reviewId: number, drafts: GitHubReviewDraft[]) {
      const comments = await api.paginate(api.pulls.listReviewComments, {
        ...repository,
        pull_number,
        per_page: 100
      })
      const roots = comments.filter(
        (c) => c.pull_request_review_id === reviewId && !c.in_reply_to_id
      )
      const threads = new Map<number, number>()
      for (const draft of drafts) {
        const index = roots.findIndex(
          (c) =>
            c.path === draft.path &&
            (c.original_line ?? c.line) === draft.line &&
            c.body.trim() === draft.body
        )
        if (index >= 0) threads.set(draft.findingId, roots.splice(index, 1)[0].id)
      }
      return threads
    },
    async resolutionPatches(number: number) {
      const { pr, files } = await snapshot(number)
      return {
        head: pr.head.sha,
        files: files.map((file) => ({
          path: file.filename,
          patch: file.patch ?? '(GitHub did not supply a text patch for this file)'
        }))
      }
    },
    async threadStates(number: number) {
      const roots = await inlineThreads(number)
      return Array.from(roots, ([id, thread]) => ({
        id,
        status: thread.status,
        commentCount: thread.comments.length,
        replies: thread.comments
          .slice(1)
          .map(({ author, content, date }) => ({ author, text: content, date }))
      }))
    },
    async postFinding(
      pull_number: number,
      expectedHead: string,
      body: string,
      filePath: string | null,
      line: number | null
    ) {
      if (!expectedHead) throw new Error('Review this PR before posting a GitHub finding.')
      if (!body.trim()) throw new Error('Comment is empty.')
      const path = filePath?.replace(/^\/+/, '')
      if (!path) throw new Error('A GitHub review comment needs a changed file.')
      const { pr, files } = await snapshot(pull_number, expectedHead)
      if (pr.state !== 'open') throw new Error('This GitHub pull request is no longer open.')
      const side = commentSide(files, path, line)
      const { data } = await api.pulls.createReviewComment({
        ...repository,
        pull_number,
        commit_id: expectedHead,
        path,
        body,
        ...(line == null ? { subject_type: 'file' as const } : { line, side })
      })
      return data.id
    },
    async changedFiles(number: number, head: string): Promise<ChangedFile[]> {
      const { files } = await snapshot(number, head)
      const types: Record<string, string> = {
        added: 'add',
        removed: 'delete',
        renamed: 'rename',
        modified: 'edit'
      }
      return files.map((file) => ({
        path: file.filename,
        previousPath: file.previous_filename,
        changeType: types[file.status] ?? file.status,
        diff: githubDiff(file)
      }))
    },
    async fileDiff(number: number, head: string, path: string) {
      const { files } = await snapshot(number, head)
      const file = files.find((item) => item.filename === path)
      if (!file) throw new Error(`No changes found for ${path} in this PR.`)
      return githubDiff(file)
    },
    async validate() {
      const { data } = await api.users.getAuthenticated()
      await api.pulls.list({ ...repository, per_page: 1 })
      return data.login
    },
    async listPullRequests(state: 'open' | 'closed' = 'open') {
      return api.paginate(api.pulls.list, { ...repository, state, per_page: 100 }, (response) =>
        response.data.filter((pr) => !pr.merged_at).map(mapPullRequest)
      )
    },
    async getPullRequest(number: number) {
      return mapPullRequest(await get(number))
    },
    review(expectedHead?: string): Required<Omit<ReviewProvider, 'followUpPaths'>> {
      let head = ''
      const patches = new Map<string, GitHubFile>()
      async function getDiff(path: string) {
        const file = patches.get(path.replace(/^\/+/, ''))
        if (!file) throw new Error(`${path} is not in the GitHub diff.`)
        return githubDiff(file)
      }
      return {
        name: 'GitHub',
        getDiff,
        async getPullRequestContext(pull_number) {
          const { pr, files } = await snapshot(pull_number, expectedHead)
          head = pr.head.sha
          patches.clear()
          for (const file of files) patches.set(file.filename, file)
          return {
            summary: [
              `${owner}/${repo} #${pull_number}: ${pr.title}`,
              `${pr.head.ref} (${head}) -> ${pr.base.ref}`,
              pr.body ?? '',
              'Changed files (use read_patch for changes and read_file for head contents):',
              ...files.map(
                (file) =>
                  `${file.status}: ${file.filename}${file.previous_filename ? ` (was ${file.previous_filename})` : ''}`
              )
            ].join('\n')
          }
        },
        async listReadTools() {
          return [
            patchTool,
            {
              name: 'read_file',
              description: 'Read a repository text file at the PR head.',
              parameters: patchTool.parameters
            }
          ]
        },
        async callReadTool(name, { path }) {
          if (!head || typeof path !== 'string' || !path) {
            throw new Error('Use a repository-relative file path from the PR.')
          }
          if (name === 'read_patch') {
            return numberedPatch(await getDiff(path))
          }
          if (name !== 'read_file') throw new Error(`Unsupported GitHub tool: ${name}`)
          return readFile(path, head)
        }
      }
    }
  }
}

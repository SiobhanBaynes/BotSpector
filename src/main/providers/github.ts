import { Octokit } from '@octokit/rest'
import { parsePatch } from 'diff'
import type {
  ChangedFile,
  FileDiff,
  PrComment,
  PrCommentThread,
  PrThreadId
} from '../../shared/types'
import type { ReviewProvider } from './reviewProvider'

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
  return { path, added, removed, lines }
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

  async function comments(pull_number: number): Promise<PrCommentThread[]> {
    const params = { ...repository, pull_number, per_page: 100 }
    const [general, reviews, inline] = await Promise.all([
      api.paginate(api.issues.listComments, {
        ...repository,
        issue_number: pull_number,
        per_page: 100
      }),
      api.paginate(api.pulls.listReviews, params),
      api.paginate(api.pulls.listReviewComments, params)
    ])
    const threads = general.map(generalComment)
    for (const review of reviews) {
      if (!review.body?.trim() || review.state === 'PENDING') continue
      threads.push({
        id: `review:${review.id}`,
        status: null,
        filePath: null,
        line: null,
        comments: [
          {
            author: review.user?.login ?? 'Deleted user',
            content: review.body,
            date: review.submitted_at ?? null
          }
        ]
      })
    }
    const roots = new Map<number, PrCommentThread>()
    // A reply can be on a different page from its root.
    for (const item of inline) {
      if (item.in_reply_to_id != null) continue
      roots.set(item.id, {
        id: `inline:${item.id}`,
        status: null,
        filePath: item.path,
        line: item.line ?? item.original_line ?? null,
        leftSide: item.side === 'LEFT',
        outdated: item.line == null && item.original_line != null,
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
    reply,
    readFile,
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
    async listPullRequests() {
      return api.paginate(
        api.pulls.list,
        { ...repository, state: 'open', per_page: 100 },
        (response) => response.data.map(mapPullRequest)
      )
    },
    async getPullRequest(number: number) {
      return mapPullRequest(await get(number))
    },
    review(expectedHead?: string): ReviewProvider {
      let head = ''
      const patches = new Map<string, string | undefined>()
      return {
        name: 'GitHub',
        async getPullRequestContext(pull_number) {
          const { pr, files } = await snapshot(pull_number, expectedHead)
          head = pr.head.sha
          patches.clear()
          for (const file of files) patches.set(file.filename, file.patch)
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
          const parameters = {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path']
          }
          return [
            {
              name: 'read_patch',
              description: 'Read the GitHub patch for one changed file.',
              parameters
            },
            {
              name: 'read_file',
              description: 'Read a repository text file at the PR head.',
              parameters
            }
          ]
        },
        async callReadTool(name, { path }) {
          if (!head || typeof path !== 'string' || !path) {
            throw new Error('Use a repository-relative file path from the PR.')
          }
          if (name === 'read_patch') {
            const patch = patches.get(path)
            if (!patch) throw new Error(`GitHub did not provide a patch for ${path}.`)
            return patch
          }
          if (name !== 'read_file') throw new Error(`Unsupported GitHub tool: ${name}`)
          return readFile(path, head)
        }
      }
    }
  }
}

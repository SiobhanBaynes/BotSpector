import { Octokit } from '@octokit/rest'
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

  return {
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
          const params = { ...repository, pull_number }
          const pr = await get(pull_number)
          const files = await api.paginate(api.pulls.listFiles, { ...params, per_page: 100 })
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
          if (
            !head ||
            typeof path !== 'string' ||
            !path ||
            path.split('/').some((part) => !part || part === '.' || part === '..')
          ) {
            throw new Error('Use a repository-relative file path from the PR.')
          }
          if (name === 'read_patch') {
            const patch = patches.get(path)
            if (!patch) throw new Error(`GitHub did not provide a patch for ${path}.`)
            return patch
          }
          if (name !== 'read_file') throw new Error(`Unsupported GitHub tool: ${name}`)
          const { data } = await api.repos.getContent({ ...repository, path, ref: head })
          if (!('content' in data) || data.encoding !== 'base64') {
            throw new Error(`GitHub did not return inline file content for ${path}.`)
          }
          return Buffer.from(data.content, 'base64').toString('utf8')
        }
      }
    }
  }
}

import { callTool, listTools } from '../mcp/adoClient'
import {
  fetchChangedFiles,
  fetchFileContentRest,
  fetchPullRequestDiffRange,
  getPullRequestContext
} from '../mcp/adoService'
import type { FileDiff } from '../../shared/types'
import {
  PullRequestHeadChanged,
  numberedPatch,
  patchTool,
  type ReviewProvider,
  type FollowUpChanges,
  type ReviewChanges
} from './reviewProvider'

// Only expose known reads. Whole-PR changes are too large for the model;
// the seed context already lists changed files for individual inspection.
const READ_ONLY_REVIEW_TOOLS = new Set([
  'repo_list_repos_by_project',
  'repo_list_pull_requests_by_repo_or_project',
  'repo_list_branches_by_repo',
  'repo_list_my_branches_by_repo',
  'repo_list_pull_request_threads',
  'repo_list_pull_request_thread_comments',
  'repo_get_repo_by_name_or_id',
  'repo_get_branch_by_name',
  'repo_get_pull_request_by_id',
  'repo_search_commits',
  'repo_list_pull_requests_by_commits',
  'repo_list_directory',
  'repo_get_file_content',
  'search_code',
  'search_wiki',
  'search_workitem',
  'pipelines_get_builds',
  'pipelines_get_build_changes',
  'pipelines_get_build_definitions',
  'pipelines_get_build_definition_revisions',
  'pipelines_get_build_log',
  'pipelines_get_build_log_by_id',
  'pipelines_get_build_status',
  'pipelines_get_run',
  'pipelines_list_runs',
  'pipelines_list_artifacts',
  'core_list_project_teams',
  'core_list_projects',
  'core_get_identity_ids',
  'work_list_team_iterations',
  'work_list_iterations',
  'work_get_team_capacity',
  'work_get_iteration_capacities',
  'work_get_team_settings',
  'wit_my_work_items',
  'wit_list_backlogs',
  'wit_list_backlog_work_items',
  'wit_get_work_item',
  'wit_get_work_items_batch_by_ids',
  'wit_list_work_item_comments',
  'wit_list_work_item_revisions',
  'wit_get_work_items_for_iteration',
  'wit_get_work_item_type',
  'wit_get_query',
  'wit_get_query_results_by_id',
  'wit_query_by_wiql',
  'wiki_list_wikis',
  'wiki_get_wiki',
  'wiki_list_pages',
  'wiki_get_page',
  'wiki_get_page_content',
  'advsec_get_alerts',
  'advsec_get_alert_details',
  'testplan_show_test_results_from_build_id',
  'testplan_list_test_cases',
  'testplan_list_test_plans',
  'testplan_list_test_suites'
])

export function isReadOnlyReviewTool(name: string): boolean {
  return READ_ONLY_REVIEW_TOOLS.has(name.toLowerCase())
}

export const azureDevOps: ReviewProvider = {
  name: 'Azure DevOps',
  getPullRequestContext: (prNumber) => getPullRequestContext(prNumber),
  async listReadTools() {
    const tools = await listTools()
    return tools
      .filter((tool) => isReadOnlyReviewTool(tool.name))
      .map((tool) => ({
        name: tool.name,
        description: tool.description.slice(0, 1024),
        parameters: tool.inputSchema ?? { type: 'object' }
      }))
  },
  async callReadTool(name, args) {
    if (!isReadOnlyReviewTool(name)) throw new Error(`Unsupported review tool: ${name}`)
    return callTool(name, args)
  }
}

async function azureChanges(
  base: string,
  head: string,
  buildDiff: (path: string, before: string, after: string) => FileDiff
): Promise<ReviewChanges> {
  const files = base === head ? [] : await fetchChangedFiles(base, head)
  const cache = new Map<string, FileDiff>()
  return {
    paths: files.map((f) => f.path),
    async getDiff(path) {
      const file = files.find((f) => f.path.replace(/^\/+/, '') === path.replace(/^\/+/, ''))
      if (!file) throw new Error(`${path} is not in the Azure DevOps diff.`)
      const cached = cache.get(file.path)
      if (cached) return cached
      const [before, after] = await Promise.all([
        fetchFileContentRest(file.path, { commit: base }),
        fetchFileContentRest(file.path, { commit: head })
      ])
      if (before == null || after == null)
        throw new Error(`Could not read both versions of ${path}.`)
      const diff = buildDiff(file.path, before, after)
      cache.set(file.path, diff)
      return diff
    }
  }
}

export async function azureFollowUp(
  prNumber: number,
  previous: string,
  head: string,
  buildDiff: (path: string, before: string, after: string) => FileDiff
): Promise<FollowUpChanges> {
  const range = await fetchPullRequestDiffRange(prNumber)
  if (range.head && range.head !== head) throw new PullRequestHeadChanged(range.head)
  if (!range.base || range.head !== head)
    throw new Error('The Azure DevOps PR changed. Refresh and try again.')
  const [current, delta] = await Promise.all([
    azureChanges(range.base, head, buildDiff),
    azureChanges(previous, head, buildDiff)
  ])
  return {
    current,
    delta,
    async readFile(path) {
      const content = await fetchFileContentRest(path, { commit: head })
      if (content == null) throw new Error(`Could not read ${path}.`)
      return content
    }
  }
}

export function azureReview(
  prNumber: number,
  expectedHead: string,
  buildDiff: (path: string, before: string, after: string) => FileDiff
) {
  async function changes() {
    const { base, head } = await fetchPullRequestDiffRange(prNumber)
    if (!base || !head || head !== expectedHead)
      throw new Error('The Azure DevOps PR changed. Refresh and review the latest commit.')
    return azureChanges(base, head, buildDiff)
  }
  let snapshot: ReturnType<typeof changes> | undefined
  async function getDiff(path: string) {
    return (await (snapshot ??= changes())).getDiff(path)
  }
  return {
    ...azureDevOps,
    getDiff,
    async listReadTools() {
      return [...(await azureDevOps.listReadTools()), patchTool]
    },
    async callReadTool(name, args) {
      if (name !== 'read_patch') return azureDevOps.callReadTool(name, args)
      if (typeof args.path !== 'string') throw new Error('Specify a changed file path.')
      return numberedPatch(await getDiff(args.path))
    }
  } satisfies ReviewProvider
}

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Finding } from '../../../src/shared/types'

vi.mock('../../../src/main/copilot/client', () => ({ complete: vi.fn() }))
vi.mock('../../../src/main/mcp/adoClient', () => ({ listTools: vi.fn() }))
vi.mock('../../../src/main/mcp/adoService', () => ({
  getPullRequestContext: vi.fn(),
  fetchPullRequestDiffRange: vi.fn(),
  fetchChangedFiles: vi.fn(),
  fetchFileContentRest: vi.fn()
}))
vi.mock('../../../src/main/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { complete } from '../../../src/main/copilot/client'
import { listTools } from '../../../src/main/mcp/adoClient'
import {
  getPullRequestContext,
  fetchPullRequestDiffRange,
  fetchChangedFiles,
  fetchFileContentRest
} from '../../../src/main/mcp/adoService'
import { assessFindingResolution, reviewPullRequest } from '../../../src/main/agent/reviewer'
import { followUpProvider } from '../../../src/main/providers/reviewProvider'
import {
  azureDevOps,
  azureFollowUp,
  azureReview,
  isReadOnlyReviewTool
} from '../../../src/main/providers/azureDevOps'

describe('reviewer tool safety', () => {
  it.each([
    'repo_get_pull_request_by_id',
    'repo_list_pull_requests_by_repo_or_project',
    'repo_list_pull_request_thread_comments',
    'repo_get_file_content',
    'repo_search_commits',
    'search_code',
    'pipelines_get_build_log',
    'wit_query_by_wiql'
  ])('allows known read operation %s', (name) => {
    expect(isReadOnlyReviewTool(name)).toBe(true)
  })

  describe('review report validation', () => {
    beforeEach(() => {
      vi.resetAllMocks()
      vi.mocked(listTools).mockResolvedValue([])
      vi.mocked(getPullRequestContext).mockResolvedValue({ summary: 'Test pull request' })
    })

    it('follows a callback into a large file omitted from the patches before accepting an unclear verdict', async () => {
      const finding: Finding = {
        id: 1,
        reviewId: 1,
        publicId: 'F-001',
        title: 'Profile saved without token',
        description: 'Check rollback',
        filePath: 'ipc.ts',
        line: 12,
        bucket: 'High',
        status: 'posted',
        comment: null,
        model: 'one',
        contributors: [],
        explanation: null
      }
      const readFile = vi
        .fn()
        .mockResolvedValue(
          'unrelated line\n'.repeat(2000) +
            'function saveRepositoryProfile(saveToken) {\nreturn db.transaction(() => {\n' +
            'update profile\n'.repeat(100) +
            'saveToken(saved.id)\n})()\n}'
        )
      const input = {
        finding,
        commentText: 'Does token failure roll back?',
        replies: [],
        diffEvidence: 'repo.saveRepositoryProfile(saveToken)',
        source: { paths: ['ipc.ts', 'db/repo.ts'], readFile }
      }
      const unclear = {
        content: '{"verdict":"unclear","explanation":"Missing implementation"}',
        toolCalls: []
      }
      vi.mocked(complete)
        .mockResolvedValueOnce(unclear)
        .mockResolvedValueOnce({
          content: null,
          toolCalls: [
            { id: 'bad', name: 'post_comment', arguments: '{}' },
            {
              id: 'read',
              name: 'read_file',
              arguments: '{"path":"db/repo.ts","search":"function saveRepositoryProfile"}'
            }
          ]
        })
        .mockResolvedValueOnce({
          content: '{"verdict":"resolved","explanation":"Inside transaction"}',
          toolCalls: []
        })
      expect(await assessFindingResolution(input, 'one')).toMatchObject({ verdict: 'resolved' })
      expect(readFile).toHaveBeenCalledExactlyOnceWith('db/repo.ts')
      const messages = vi.mocked(complete).mock.calls[2][0].messages
      expect(messages.at(-2)?.content).toContain('Unavailable tool')
      expect(messages.at(-1)?.content).toContain('db.transaction')
      expect(messages.at(-1)?.content).toContain('saveToken(saved.id)')

      vi.mocked(complete).mockResolvedValueOnce(unclear)
      const restricted = { ...input, source: { ...input.source, toolAllowlist: ['read_patch'] } }
      expect(await assessFindingResolution(restricted, 'one')).toMatchObject({ verdict: 'unclear' })
      expect(vi.mocked(complete).mock.calls.at(-1)?.[0].tools).toBeUndefined()
      expect(readFile).toHaveBeenCalledTimes(1)
    })

    it('uses only the selected provider and rejects calls outside its advertised tools', async () => {
      const provider = {
        name: 'GitHub',
        getPullRequestContext: vi.fn().mockResolvedValue({ summary: 'GitHub PR' }),
        listReadTools: async () => [{ name: 'read_file', description: 'Read', parameters: {} }],
        callReadTool: vi.fn().mockResolvedValue('file contents')
      }
      vi.mocked(complete)
        .mockResolvedValueOnce({
          content: null,
          toolCalls: [
            { id: '1', name: 'read_file', arguments: '{"path":"index.ts"}' },
            { id: '2', name: 'post_comment', arguments: '{}' }
          ]
        })
        .mockResolvedValueOnce({ content: '{"findings":[]}', toolCalls: [] })

      await reviewPullRequest(provider, 42, 'test-model')

      expect(provider.getPullRequestContext).toHaveBeenCalledWith(42)
      expect(provider.callReadTool).toHaveBeenCalledTimes(1)
      expect(provider.callReadTool).toHaveBeenCalledWith('read_file', { path: 'index.ts' })
      expect(getPullRequestContext).not.toHaveBeenCalled()
      expect(listTools).not.toHaveBeenCalled()
    })

    it('checks reported lines and recovers missing lines from a single pinned Azure diff', async () => {
      vi.mocked(fetchPullRequestDiffRange).mockResolvedValue({ base: 'base', head: 'head' })
      vi.mocked(fetchChangedFiles).mockResolvedValue([{ path: '/a.ts', changeType: 'edit' }])
      vi.mocked(fetchFileContentRest).mockResolvedValueOnce('old').mockResolvedValueOnce('new')
      const provider = azureReview(42, 'head', (path) => ({
        path,
        added: 1,
        removed: 1,
        lines: [
          { kind: 'del', oldLine: 7, newLine: null, text: 'old' },
          { kind: 'add', oldLine: null, newLine: 12, text: 'new' }
        ]
      }))
      const report = [12, null, 7].map((line) => ({
        title: 'Check call',
        description: 'Details',
        bucket: 'High',
        file: 'a.ts',
        line
      }))
      vi.mocked(complete)
        .mockResolvedValueOnce({ content: JSON.stringify({ findings: report }), toolCalls: [] })
        .mockResolvedValueOnce({ content: '{"line":12}', toolCalls: [] })
        .mockResolvedValueOnce({ content: '{"line":7}', toolCalls: [] })
      const result = await reviewPullRequest(provider, 42, 'test-model')
      expect(result.findings.map((f) => f.line)).toEqual([12, 12, null])
      expect(vi.mocked(complete).mock.calls[1][0].messages[1].content).toContain('12: +new')
      expect(await provider.callReadTool('read_patch', { path: '/a.ts' })).toBe('-: -old\n12: +new')
      expect(fetchFileContentRest).toHaveBeenCalledTimes(2)
      expect(fetchFileContentRest).toHaveBeenCalledWith('/a.ts', { commit: 'head' })
    })

    it('limits Azure follow-up discovery to the previous review range and excludes repeats', async () => {
      vi.mocked(fetchPullRequestDiffRange).mockResolvedValue({ base: 'base', head: 'head' })
      vi.mocked(fetchChangedFiles).mockImplementation(async (base) =>
        base === 'old'
          ? [{ path: '/a.ts', changeType: 'edit' }]
          : [{ path: '/b.ts', changeType: 'edit' }]
      )
      vi.mocked(fetchFileContentRest).mockResolvedValueOnce('old').mockResolvedValueOnce('new')
      const changes = await azureFollowUp(42, 'old', 'head', (path) => ({
        path,
        added: 1,
        removed: 0,
        lines: [{ kind: 'add', oldLine: null, newLine: 1, text: 'new' }]
      }))
      const provider = followUpProvider('Azure DevOps', 'old', 'head', changes)
      expect(await provider.callReadTool('read_patch', { path: 'a.ts' })).toBe('1: +new')
      expect(fetchFileContentRest).toHaveBeenCalledWith('/a.ts', { commit: 'old' })
      await expect(provider.callReadTool('read_patch', { path: 'b.ts' })).rejects.toThrow('not in')
      const report = ['a.ts', 'b.ts'].map((file) => ({
        file,
        title: 'Already raised',
        description: 'Details',
        bucket: 'High',
        line: 1
      }))
      vi.mocked(complete).mockResolvedValueOnce({
        content: JSON.stringify({ findings: report }),
        toolCalls: []
      })
      const existing: Finding = {
        id: 1,
        reviewId: 1,
        publicId: 'F-001',
        title: 'Already raised',
        description: 'Details',
        filePath: '/a.ts',
        line: 1,
        bucket: 'High',
        model: 'test-model',
        contributors: [],
        status: 'open',
        comment: null,
        explanation: null
      }
      const result = await reviewPullRequest(
        provider,
        42,
        'test-model',
        undefined,
        undefined,
        [],
        [existing]
      )
      expect(result.findings).toEqual([])
      expect(complete).toHaveBeenCalledTimes(1)
    })

    it('refuses to locate a line on a different Azure head', async () => {
      vi.mocked(fetchPullRequestDiffRange).mockResolvedValue({ base: 'base', head: 'updated' })
      const provider = azureReview(42, 'original', vi.fn())
      await expect(provider.getDiff('a.ts')).rejects.toThrow('changed')
      expect(fetchFileContentRest).not.toHaveBeenCalled()
    })

    it('normalizes findings with missing or nullable optional fields', async () => {
      vi.mocked(complete).mockResolvedValue({
        toolCalls: [],
        content: JSON.stringify({
          findings: [
            { bucket: ' high ', title: ' First ', description: ' Details ' },
            {
              id: ' F-002 ',
              bucket: 'Low',
              title: 'Second',
              description: 'Details',
              file: null,
              line: null
            }
          ]
        })
      })

      const result = await reviewPullRequest(azureDevOps, 42, 'test-model')

      expect(result.findings).toEqual([
        {
          publicId: 'F-001',
          bucket: 'High',
          title: 'First',
          description: 'Details',
          filePath: null,
          line: null
        },
        {
          publicId: 'F-002',
          bucket: 'Low',
          title: 'Second',
          description: 'Details',
          filePath: null,
          line: null
        }
      ])
    })

    it('rejects malformed findings after requesting a repaired report', async () => {
      vi.mocked(complete).mockResolvedValue({
        toolCalls: [],
        content: JSON.stringify({
          findings: [{ bucket: 'High', title: 'Invalid', description: 'Details', line: '12' }]
        })
      })

      await expect(reviewPullRequest(azureDevOps, 42, 'test-model')).rejects.toThrow(
        'The model did not return valid JSON findings.'
      )
      expect(complete).toHaveBeenCalledTimes(2)
      expect(vi.mocked(complete).mock.calls[1][0].messages.at(-1)).toMatchObject({
        role: 'user',
        content: expect.stringContaining('not valid JSON')
      })
    })

    it('validates merge decisions and converts duplicate findings into contributions', async () => {
      const existing: Finding = {
        id: 1,
        reviewId: 1,
        publicId: 'F-001',
        bucket: 'High',
        title: 'Existing issue',
        description: 'Details',
        filePath: null,
        line: null,
        status: 'open',
        explanation: null,
        comment: null,
        model: 'previous-model',
        contributors: []
      }
      vi.mocked(complete)
        .mockResolvedValueOnce({
          toolCalls: [],
          content: JSON.stringify({
            findings: [{ bucket: 'High', title: 'Same issue', description: 'Details' }]
          })
        })
        .mockResolvedValueOnce({
          toolCalls: [],
          content: JSON.stringify({ decisions: [{ candidateIndex: 0, duplicateOf: 'F-001' }] })
        })

      await expect(
        reviewPullRequest(azureDevOps, 42, 'test-model', undefined, undefined, [], [existing])
      ).resolves.toMatchObject({
        findings: [],
        additions: [{ publicId: 'F-001', note: 'Same issue' }]
      })
    })
  })

  it.each([
    'pipelines_run_pipeline',
    'pipelines_build_download',
    'pipelines_download_artifact',
    'pipelines_queue',
    'repo_vote_pull_request',
    'repo_update_pull_request_thread',
    'future_unknown_operation'
  ])('blocks write or unknown operation %s', (name) => {
    expect(isReadOnlyReviewTool(name)).toBe(false)
  })
})

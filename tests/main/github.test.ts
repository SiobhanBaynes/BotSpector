import { afterEach, describe, expect, it, vi } from 'vitest'
import { githubRepository, listGitHubRepositories } from '../../src/main/providers/github'

const pr = {
  number: 12,
  title: 'Example',
  user: { login: 'reviewer' },
  state: 'open',
  draft: true,
  head: { ref: 'topic', sha: 'abc' },
  base: { ref: 'main', sha: 'def' },
  changed_files: 1
}

function mockApi() {
  const request = vi.fn<typeof fetch>()
  vi.stubGlobal('fetch', request)
  return request
}

afterEach(() => vi.unstubAllGlobals())

describe('GitHub repository access', () => {
  it('follows repository pagination and returns only repository names', async () => {
    const request = mockApi()
    request
      .mockResolvedValueOnce(
        Response.json([{ full_name: 'org/one' }], {
          headers: { link: '<https://api.github.com/user/repos?page=2>; rel="next"' }
        })
      )
      .mockResolvedValueOnce(Response.json([{ full_name: 'org/two' }]))
    expect(await listGitHubRepositories('test')).toEqual(['org/one', 'org/two'])
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('maps open PR numbers, head commits and draft status into the review queue', async () => {
    const request = mockApi()
    request.mockResolvedValueOnce(Response.json([pr]))
    const github = githubRepository('test', 'org', 'one')
    expect(await github.listPullRequests()).toMatchObject([
      {
        adoPrId: 12,
        author: 'reviewer',
        headCommit: 'abc',
        status: 'active',
        isDraft: true,
        sourceBranch: 'topic',
        targetBranch: 'main'
      }
    ])
    expect(String(request.mock.calls[0][0])).toContain('/repos/org/one/pulls?')
  })

  it('pins file reads to the reviewed head and serves patches without extra calls', async () => {
    const request = mockApi()
    request
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(
        Response.json([{ filename: 'src/a.ts', status: 'modified', patch: '+hello' }])
      )
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(Response.json({ encoding: 'base64', content: 'aGVsbG8=' }))
    const provider = githubRepository('test', 'org', 'one').review('abc')
    expect((await provider.getPullRequestContext(12)).summary).toContain('src/a.ts')
    expect(await provider.callReadTool('read_patch', { path: 'src/a.ts' })).toBe('+hello')
    expect(await provider.callReadTool('read_file', { path: 'src/a.ts', ref: 'main' })).toBe(
      'hello'
    )
    expect(decodeURIComponent(String(request.mock.calls[3][0]))).toContain(
      '/repos/org/one/contents/src/a.ts?ref=abc'
    )
    await expect(provider.callReadTool('post', { path: 'src/a.ts' })).rejects.toThrow('Unsupported')
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('rejects a review when the head changes while loading files', async () => {
    const request = mockApi()
    request
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(Response.json([{ filename: 'src/a.ts' }]))
      .mockResolvedValueOnce(Response.json({ ...pr, head: { ...pr.head, sha: 'new' } }))
    const provider = githubRepository('test', 'org', 'one').review('abc')
    await expect(provider.getPullRequestContext(12)).rejects.toThrow('changed while loading')
  })
})

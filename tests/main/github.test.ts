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

const root = {
  id: 7,
  user: { login: 'sam' },
  body: 'Check this line',
  path: 'a.ts',
  line: 8,
  created_at: '2026-01-02T00:00:00Z'
}

function discussionApi() {
  const request = mockApi()
  request.mockImplementation(async (input, init) => {
    const url = new URL(String(input))
    if (init?.method === 'POST') {
      return Response.json({ ...root, id: 9, body: 'Done' })
    }
    switch (url.pathname) {
      case '/repos/org/one/issues/12/comments':
        return Response.json([{ ...root, body: 'General' }])
      case '/repos/org/one/pulls/12/reviews':
        return Response.json([
          { id: 7, user: root.user, submitted_at: '2026-01-01T00:00:00Z', body: 'Summary' },
          { id: 8, body: '' }
        ])
      case '/repos/org/one/pulls/12/comments':
        return url.searchParams.has('page')
          ? Response.json([{ ...root, id: 8, in_reply_to_id: 7, body: 'Following up' }])
          : Response.json([root], {
              headers: {
                link: '<https://api.github.com/repos/org/one/pulls/12/comments?page=2>; rel="next"'
              }
            })
      default:
        throw new Error(`Unexpected request: ${url.pathname}`)
    }
  })
  return request
}

describe('GitHub repository access', () => {
  it('groups paginated replies under their root without merging different kinds of comments', async () => {
    const request = discussionApi()
    const threads = await githubRepository('test', 'org', 'one').comments(12)
    expect(threads).toMatchObject([
      { id: 'review:7', comments: [{ content: 'Summary' }] },
      { id: 'general:7', filePath: null, comments: [{ content: 'General' }] },
      {
        id: 'inline:7',
        filePath: 'a.ts',
        line: 8,
        comments: [{ author: 'sam', content: 'Check this line' }, { content: 'Following up' }]
      }
    ])
    expect(request.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  })

  it.each([
    ['inline:7', 'pulls/12/comments/7/replies'],
    ['general:7', 'issues/12/comments'],
    ['review:7', 'issues/12/comments']
  ] as const)('posts once to the appropriate endpoint for %s', async (id, endpoint) => {
    const request = discussionApi()
    const threads = await githubRepository('test', 'org', 'one').reply(12, id, 'Done')
    expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toEqual([
      [
        `https://api.github.com/repos/org/one/${endpoint}`,
        expect.objectContaining({ body: '{"body":"Done"}' })
      ]
    ])
    expect(threads.at(-1)?.comments.at(-1)?.content).toBe('Done')
    expect(threads.at(-1)?.id).toBe(id === 'inline:7' ? 'inline:7' : 'general:9')
  })

  it('does not post to an unknown or mismatched thread', async () => {
    const request = discussionApi()
    await expect(
      githubRepository('test', 'org', 'one').reply(12, 'inline:99', 'Done')
    ).rejects.toThrow('not found')
    expect(request.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
  })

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

  it('maps renamed files and keeps independent line numbers across GitHub hunks', async () => {
    const request = mockApi()
    request
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(
        Response.json([
          {
            filename: 'new.ts',
            previous_filename: 'old.ts',
            status: 'renamed',
            additions: 2,
            deletions: 1,
            patch: '@@ -2,2 +2,3 @@ helper\n keep\n-old\n+new\n+extra\n@@ -20 +21 @@\n context'
          }
        ])
      )
      .mockResolvedValueOnce(Response.json(pr))
    const github = githubRepository('test', 'org', 'one')
    const [file] = await github.changedFiles(12, 'abc')
    expect(file).toMatchObject({
      path: 'new.ts',
      previousPath: 'old.ts',
      changeType: 'rename',
      diff: {
        added: 2,
        removed: 1,
        lines: [
          { kind: 'ctx', oldLine: 2, newLine: 2, text: 'keep' },
          { kind: 'del', oldLine: 3, newLine: null, text: 'old' },
          { kind: 'add', oldLine: null, newLine: 3, text: 'new' },
          { kind: 'add', oldLine: null, newLine: 4, text: 'extra' },
          { kind: 'gap' },
          { kind: 'ctx', oldLine: 20, newLine: 21, text: 'context' }
        ]
      }
    })
  })

  it('distinguishes deleted files, pure renames and missing or incomplete patches', async () => {
    const request = mockApi()
    const snapshot = { ...pr, changed_files: 4 }
    request
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(
        Response.json([
          {
            filename: 'gone',
            status: 'removed',
            additions: 0,
            deletions: 1,
            patch: '@@ -1 +0,0 @@\n-bye\n\\ No newline at end of file'
          },
          {
            filename: 'renamed',
            previous_filename: 'old',
            status: 'renamed',
            additions: 0,
            deletions: 0
          },
          { filename: 'binary', status: 'added', additions: 0, deletions: 0 },
          {
            filename: 'large',
            status: 'modified',
            additions: 100,
            deletions: 0,
            patch: '@@ -0,0 +1 @@\n+partial'
          }
        ])
      )
      .mockResolvedValueOnce(Response.json(snapshot))
    const files = await githubRepository('test', 'org', 'one').changedFiles(12, 'abc')
    expect(files[0]).toMatchObject({
      changeType: 'delete',
      diff: { lines: [{ kind: 'del', oldLine: 1, newLine: null }] }
    })
    expect(files[1].diff).toEqual({ path: 'renamed', added: 0, removed: 0, lines: [] })
    expect(files[2].diff?.unavailable).toContain('no text diff')
    expect(files[3].diff?.unavailable).toContain('incomplete')
    expect(request).toHaveBeenCalledTimes(3)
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

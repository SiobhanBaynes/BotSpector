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
  node_id: 'root-node',
  user: { login: 'sam' },
  body: 'Check this line',
  path: 'a.ts',
  line: 8,
  created_at: '2026-01-02T00:00:00Z'
}

function discussionApi(resolved = false, state = 'COMMENTED', body = 'Summary') {
  const request = mockApi()
  request.mockImplementation(async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/graphql') {
      const { query, variables } = JSON.parse(String(init?.body))
      if (query.startsWith('mutation')) {
        return Response.json({
          data: {
            update: { thread: { isResolved: query.includes('update: resolveReviewThread') } }
          }
        })
      }
      const first = !variables.cursor
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: first
                  ? []
                  : [
                      {
                        id: 'thread-node',
                        isResolved: resolved,
                        isOutdated: false,
                        comments: { nodes: [{ id: root.node_id }] }
                      }
                    ],
                pageInfo: { hasNextPage: first, endCursor: first ? 'next' : null }
              }
            }
          }
        }
      })
    }
    if (init?.method === 'POST') {
      return Response.json({ ...root, id: 9, body: 'Done' })
    }
    switch (url.pathname) {
      case '/repos/org/one/pulls/comments/7':
        return Response.json(root)
      case '/repos/org/one/issues/12/comments':
        return Response.json([{ ...root, body: 'General' }])
      case '/repos/org/one/pulls/12/reviews':
        return Response.json([
          { id: 7, user: root.user, submitted_at: '2026-01-01T00:00:00Z', body, state },
          { id: 8, body: '', state: 'COMMENTED' }
        ])
      case '/repos/org/one/pulls/12/comments':
        return url.searchParams.has('page')
          ? Response.json([
              { ...root, id: 8, pull_request_review_id: 8, in_reply_to_id: 7, body: 'Following up' }
            ])
          : Response.json([{ ...root, pull_request_review_id: 7 }], {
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

function pendingPage(
  comments: { id: string; path: string; body: string; line: number | null }[] | null,
  endCursor: string | null = null
) {
  const nodes = comments
    ? [
        {
          viewerDidAuthor: true,
          id: 'review-node',
          fullDatabaseId: '6369954794',
          body: 'Existing summary',
          commit: { oid: 'earlier' },
          comments: {
            nodes: comments.map((c) => ({
              ...c,
              originalLine: c.line,
              outdated: false,
              replyTo: null
            })),
            pageInfo: { hasNextPage: !!endCursor, endCursor }
          }
        }
      ]
    : [{ viewerDidAuthor: false }]
  return Response.json({
    data: { repository: { pullRequest: { headRefOid: 'abc', reviews: { nodes } } } }
  })
}

describe('GitHub repository access', () => {
  it.each(['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] as const)(
    'submits a %s review against the confirmed commit only',
    async (event) => {
      const request = mockApi()
      request.mockResolvedValueOnce(Response.json({ ...pr, draft: false }))
      if (event !== 'COMMENT') request.mockResolvedValueOnce(Response.json({ login: 'other' }))
      request.mockResolvedValueOnce(pendingPage(null))
      request.mockResolvedValueOnce(
        Response.json({ html_url: 'https://github.com/org/one/pull/12#review' })
      )
      const github = githubRepository('test', 'org', 'one')
      await expect(
        github.submitReview(12, 'abc', event, ' Review summary ')
      ).resolves.toMatchObject({
        url: 'https://github.com/org/one/pull/12#review'
      })
      const writes = request.mock.calls.filter(
        ([url, init]) => init?.method === 'POST' && !String(url).endsWith('/graphql')
      )
      expect(writes).toHaveLength(1)
      expect(writes[0][0]).toBe('https://api.github.com/repos/org/one/pulls/12/reviews')
      expect(JSON.parse(String(writes[0][1]?.body))).toEqual({
        commit_id: 'abc',
        event,
        body: 'Review summary'
      })
    }
  )

  const drafts = [
    { findingId: 1, path: 'a.ts', line: 1, body: 'First' },
    { findingId: 2, path: 'a.ts', line: 2, body: 'Second' }
  ]
  function reviewApi() {
    return mockApi()
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(
        Response.json([
          {
            filename: 'a.ts',
            status: 'added',
            additions: 2,
            deletions: 0,
            patch: '@@ -0,0 +1,2 @@\n+one\n+two'
          }
        ])
      )
      .mockResolvedValueOnce(Response.json(pr))
  }

  it('sends selected drafts in one review and matches only its threads regardless of order', async () => {
    const request = reviewApi()
      .mockResolvedValueOnce(pendingPage(null))
      .mockResolvedValueOnce(
        Response.json({ id: 31, html_url: 'https://github.com/org/one/pull/12#review' })
      )
      .mockResolvedValueOnce(
        Response.json([
          { ...root, pull_request_review_id: 30, body: 'First', line: 1 },
          { ...root, pull_request_review_id: 31, id: 9, body: 'Second', line: 2 },
          { ...root, pull_request_review_id: 31, id: 8, body: 'First', original_line: 1 }
        ])
      )
    const github = githubRepository('test', 'org', 'one')
    const result = await github.submitReview(12, 'abc', 'COMMENT', 'Summary', drafts)
    expect(await github.reviewThreads(12, result.reviewId, drafts)).toEqual(
      new Map([
        [1, 8],
        [2, 9]
      ])
    )
    const writes = request.mock.calls.filter(
      ([url, init]) => init?.method === 'POST' && !String(url).endsWith('/graphql')
    )
    expect(writes).toHaveLength(1)
    expect(JSON.parse(String(writes[0][1]?.body))).toEqual({
      commit_id: 'abc',
      event: 'COMMENT',
      body: 'Summary',
      comments: [
        { path: 'a.ts', line: 1, side: 'RIGHT', body: 'First' },
        { path: 'a.ts', line: 2, side: 'RIGHT', body: 'Second' }
      ]
    })
  })

  const existing = { id: 'existing', path: 'other.ts', line: null, body: 'File comment' }
  const first = { id: 'first', path: 'a.ts', line: 1, body: 'First' }
  const second = { id: 'second', path: 'a.ts', line: 2, body: 'Second' }

  it('previews all pending pages and submits only new threads with the confirmed review', async () => {
    const request = mockApi()
      .mockResolvedValueOnce(pendingPage([existing], 'next'))
      .mockResolvedValueOnce(pendingPage([first]))
    const github = githubRepository('test', 'org', 'one')
    const pending = await github.pendingReview(12)
    expect(pending).toMatchObject({ body: 'Existing summary', comments: [existing, first] })
    expect(JSON.parse(String(request.mock.calls[1][1]?.body)).variables.cursor).toBe('next')
    request
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(
        Response.json([
          {
            filename: 'a.ts',
            status: 'added',
            additions: 2,
            deletions: 0,
            patch: '@@ -0,0 +1,2 @@\n+one\n+two'
          }
        ])
      )
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(pendingPage([existing, first]))
      .mockResolvedValueOnce(
        Response.json({
          data: {
            addPullRequestReviewThread: { thread: { comments: { nodes: [{ id: 'second' }] } } }
          }
        })
      )
      .mockResolvedValueOnce(pendingPage([existing, first, second]))
      .mockResolvedValueOnce(
        Response.json({ id: 6369954794, html_url: 'https://github.com/org/one/pull/12#review' })
      )
    const body = 'Existing summary\n\nNew summary'
    await expect(
      github.submitReview(12, 'abc', 'COMMENT', body, drafts, pending)
    ).resolves.toMatchObject({ reviewId: 6369954794 })
    expect(JSON.parse(String(request.mock.calls[6][1]?.body)).variables.input).toEqual({
      pullRequestReviewId: 'review-node',
      path: 'a.ts',
      line: 2,
      side: 'RIGHT',
      body: 'Second'
    })
    expect(request.mock.calls[8][0]).toBe(
      'https://api.github.com/repos/org/one/pulls/12/reviews/6369954794/events'
    )
    expect(JSON.parse(String(request.mock.calls[8][1]?.body))).toEqual({ event: 'COMMENT', body })
    expect(request).toHaveBeenCalledTimes(9)
  })

  it('does not publish an unseen pending review or changed comments', async () => {
    const request = mockApi().mockResolvedValueOnce(pendingPage([existing]))
    const github = githubRepository('test', 'org', 'one')
    const pending = await github.pendingReview(12)
    for (const confirmed of [null, pending]) {
      request
        .mockResolvedValueOnce(Response.json(pr))
        .mockResolvedValueOnce(pendingPage([{ ...existing, body: 'Changed' }]))
      await expect(
        github.submitReview(12, 'abc', 'COMMENT', 'Summary', [], confirmed)
      ).rejects.toThrow('pending GitHub review changed')
    }
    expect(request).toHaveBeenCalledTimes(5)
  })

  it('leaves the review pending if another comment appears while staging', async () => {
    const request = mockApi().mockResolvedValueOnce(pendingPage([existing]))
    const github = githubRepository('test', 'org', 'one')
    const pending = await github.pendingReview(12)
    request
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(
        Response.json([
          {
            filename: 'a.ts',
            status: 'added',
            additions: 1,
            deletions: 0,
            patch: '@@ -0,0 +1 @@\n+one'
          }
        ])
      )
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(pendingPage([existing]))
      .mockResolvedValueOnce(
        Response.json({
          data: {
            addPullRequestReviewThread: { thread: { comments: { nodes: [{ id: 'first' }] } } }
          }
        })
      )
      .mockResolvedValueOnce(pendingPage([existing, first, second]))
    await expect(
      github.submitReview(12, 'abc', 'COMMENT', 'Summary', [drafts[0]], pending)
    ).rejects.toThrow('Review not submitted')
    expect(request.mock.calls.some(([url]) => String(url).endsWith('/events'))).toBe(false)
  })

  it('rejects the whole review if even one anchor is outside the diff', async () => {
    const request = reviewApi()
    await expect(
      githubRepository('test', 'org', 'one').submitReview(12, 'abc', 'COMMENT', 'Summary', [
        drafts[0],
        { ...drafts[1], line: 99 }
      ])
    ).rejects.toThrow('Line 99')
    expect(request.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  })

  it('refuses self-approval, missing explanations and stale review submissions before posting', async () => {
    const request = mockApi()
    request
      .mockResolvedValueOnce(Response.json({ ...pr, draft: false }))
      .mockResolvedValueOnce(Response.json({ login: 'Reviewer' }))
      .mockResolvedValueOnce(Response.json(pr))
    const github = githubRepository('test', 'org', 'one')
    await expect(github.submitReview(12, 'abc', 'APPROVE', '')).rejects.toThrow('your own')
    await expect(github.submitReview(12, 'abc', 'REQUEST_CHANGES', ' ')).rejects.toThrow('message')
    await expect(github.submitReview(12, 'old', 'APPROVE', '')).rejects.toThrow('changed')
    expect(request.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  })

  it('groups paginated replies under their root without merging different kinds of comments', async () => {
    const request = discussionApi()
    const threads = await githubRepository('test', 'org', 'one').comments(12)
    expect(threads).toMatchObject([
      {
        id: 'review:7',
        githubReview: { state: 'COMMENTED', threadIds: ['inline:7'] },
        comments: [{ content: 'Summary' }]
      },
      { id: 'general:7', filePath: null, comments: [{ content: 'General' }] },
      {
        id: 'inline:7',
        status: 'active',
        filePath: 'a.ts',
        line: 8,
        comments: [{ author: 'sam', content: 'Check this line' }, { content: 'Following up' }]
      }
    ])
    expect(
      request.mock.calls.every(
        ([, init]) =>
          init?.method === 'GET' || JSON.parse(String(init?.body)).query.startsWith('query')
      )
    ).toBe(true)
  })

  it.each(['APPROVED', 'CHANGES_REQUESTED'])(
    'keeps a %s decision even without a summary',
    async (state) => {
      discussionApi(false, state, '')
      const threads = await githubRepository('test', 'org', 'one').comments(12)
      expect(threads[0].githubReview).toEqual({ state, threadIds: ['inline:7'] })
    }
  )

  it('leaves a single comment without a review summary standalone', async () => {
    discussionApi(false, 'COMMENTED', '')
    const threads = await githubRepository('test', 'org', 'one').comments(12)
    expect(threads.map((t) => t.id)).toEqual(['general:7', 'inline:7'])
  })

  it.each([
    ['inline:7', 'pulls/12/comments/7/replies'],
    ['general:7', 'issues/12/comments'],
    ['review:7', 'issues/12/comments']
  ] as const)('posts once to the appropriate endpoint for %s', async (id, endpoint) => {
    const request = discussionApi()
    const threads = await githubRepository('test', 'org', 'one').reply(12, id, 'Done')
    expect(
      request.mock.calls.filter(
        ([url, init]) => init?.method === 'POST' && !String(url).endsWith('/graphql')
      )
    ).toEqual([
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
    expect(
      request.mock.calls.some(
        ([url, init]) => init?.method === 'POST' && !String(url).endsWith('/graphql')
      )
    ).toBe(false)
  })

  it.each([
    ['fixed', false, 'resolveReviewThread'],
    ['active', true, 'unresolveReviewThread']
  ] as const)(
    'sets %s using the matching GraphQL thread, not the REST comment ID',
    async (status, resolved, action) => {
      const request = discussionApi(resolved)
      await githubRepository('test', 'org', 'one').setThreadStatus(12, 7, status)
      expect(JSON.parse(String(request.mock.calls.at(-1)?.[1]?.body))).toMatchObject({
        query: expect.stringContaining(`update: ${action}(`),
        variables: { id: 'thread-node' }
      })
    }
  )

  it('syncs resolved threads and replies under the stored numeric root ID', async () => {
    discussionApi(true)
    const threads = await githubRepository('test', 'org', 'one').threadStates(12)
    expect(threads).toMatchObject([
      { id: 7, status: 'fixed', commentCount: 2, replies: [{ text: 'Following up' }] }
    ])
  })

  it.each([
    ['added', 1, { line: 1, side: 'RIGHT' }],
    ['removed', 1, { line: 1, side: 'LEFT' }],
    ['added', null, { subject_type: 'file' }]
  ] as const)('posts a %s finding at %s on the reviewed commit', async (status, line, anchor) => {
    const request = mockApi()
    const change =
      status === 'added'
        ? { additions: 1, deletions: 0, patch: '@@ -0,0 +1 @@\n+new' }
        : { additions: 0, deletions: 1, patch: '@@ -1 +0,0 @@\n-old' }
    request
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(Response.json([{ filename: 'a.ts', status, ...change }]))
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(Response.json(root))
    expect(
      await githubRepository('test', 'org', 'one').postFinding(
        12,
        'abc',
        'Check this',
        '/a.ts',
        line
      )
    ).toBe(7)
    const [url, init] = request.mock.calls[3]
    expect(url).toBe('https://api.github.com/repos/org/one/pulls/12/comments')
    expect(JSON.parse(String(init?.body))).toEqual({
      path: 'a.ts',
      body: 'Check this',
      commit_id: 'abc',
      ...anchor
    })
  })

  it.each([
    ['stale', 1],
    ['abc', 99]
  ] as const)('does not post when commit %s or line %s is stale', async (head, line) => {
    const request = mockApi()
    request
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(
        Response.json([
          {
            filename: 'a.ts',
            status: 'added',
            additions: 1,
            deletions: 0,
            patch: '@@ -0,0 +1 @@\n+new'
          }
        ])
      )
      .mockResolvedValueOnce(Response.json(pr))
    await expect(
      githubRepository('test', 'org', 'one').postFinding(12, head, 'Check this', 'a.ts', line)
    ).rejects.toThrow(/changed|not in/)
    expect(request.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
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

  it('preserves decisions across comments and keeps a requested re-review actionable', async () => {
    const request = discussionApi()
    request.mockResolvedValueOnce(
      Response.json([
        { user: { login: 'Sam' }, state: 'CHANGES_REQUESTED' },
        { user: { login: 'sam' }, state: 'APPROVED' },
        { user: { login: 'sam' }, state: 'COMMENTED' },
        { user: { login: 'other' }, state: 'DISMISSED' }
      ])
    )
    const activity = await githubRepository('test', 'org', 'one').reviewActivity(12, ['sam'], 'Sam')
    expect(activity).toMatchObject({
      approvals: 1,
      myVote: 0,
      reviewerCount: 1,
      commentCount: 1,
      unresolvedCommentCount: 1,
      githubReviewers: { requested: ['sam'], decisions: [{ login: 'sam', state: 'APPROVED' }] }
    })
  })

  it('blocks publication to a same-named fork branch or a moved PR', async () => {
    const request = mockApi()
    const github = githubRepository('test', 'org', 'one')
    for (const full_name of ['fork/one', 'org/one', 'org/one'])
      request.mockResolvedValueOnce(
        Response.json({ ...pr, head: { ...pr.head, repo: { full_name } } })
      )
    await expect(github.assertPublishTarget(12, 'topic', 'abc')).rejects.toThrow('fork')
    await expect(github.assertPublishTarget(12, 'topic', 'old')).rejects.toThrow('changed')
    await expect(github.assertPublishTarget(12, 'topic', 'abc')).resolves.toBeUndefined()
  })

  it.each(['draft', 'ready'] as const)('uses the PR node ID to mark a PR %s', async (action) => {
    const draft = action === 'draft'
    const request = mockApi()
      .mockResolvedValueOnce(Response.json({ ...pr, node_id: 'node', draft: !draft }))
      .mockResolvedValueOnce(
        Response.json({ data: { update: { pullRequest: { isDraft: draft } } } })
      )
    await expect(
      githubRepository('test', 'org', 'one').changeState(12, 'abc', action)
    ).resolves.toMatchObject({ isDraft: draft })
    const body = JSON.parse(String(request.mock.calls[1][1]?.body))
    expect(body.variables.id).toBe('node')
    expect(body.query).toContain(
      draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview'
    )
  })

  it.each(['close', 'reopen'] as const)('updates the GitHub PR state for %s', async (action) => {
    const state = action === 'close' ? 'closed' : 'open'
    const request = mockApi()
      .mockResolvedValueOnce(
        Response.json({ ...pr, state: state === 'closed' ? 'open' : 'closed' })
      )
      .mockResolvedValueOnce(Response.json({ ...pr, state }))
    await githubRepository('test', 'org', 'one').changeState(12, 'abc', action)
    expect(request.mock.calls[1][1]?.method).toBe('PATCH')
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toEqual({ state })
  })

  it('never reopens merged or stale PRs', async () => {
    const request = mockApi()
      .mockResolvedValueOnce(Response.json({ ...pr, state: 'closed', merged_at: '2026-01-01' }))
      .mockResolvedValueOnce(Response.json({ ...pr, state: 'closed' }))
    const github = githubRepository('test', 'org', 'one')
    for (const head of ['abc', 'old'])
      await expect(github.changeState(12, head, 'reopen')).rejects.toThrow('changed')
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('maps open PR numbers, head commits and draft status into the review queue', async () => {
    const request = mockApi()
    request.mockResolvedValueOnce(
      Response.json([
        { ...pr, requested_reviewers: [{ login: 'jo' }], requested_teams: [{ slug: 'core' }] }
      ])
    )
    const github = githubRepository('test', 'org', 'one')
    expect(await github.listPullRequests()).toMatchObject([
      {
        adoPrId: 12,
        requested: ['jo', '@core'],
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

  it('compares the last review with the pinned GitHub head separately from the full PR', async () => {
    const file = {
      filename: 'a.ts',
      status: 'added',
      additions: 1,
      deletions: 0,
      patch: '@@ -0,0 +1 @@\n+new'
    }
    const request = mockApi()
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(Response.json([file]))
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(
        Response.json({
          merge_base_commit: { sha: 'old' },
          files: [{ ...file, filename: 'new.ts' }]
        })
      )
    const changes = await githubRepository('test', 'org', 'one').followUp(12, 'old', 'abc')
    expect(String(request.mock.calls[3][0])).toContain('/compare/old...abc')
    expect(changes.delta.paths).toEqual(['new.ts'])
    expect(changes.current.paths).toEqual(['a.ts'])
    await expect(changes.delta.getDiff('a.ts')).rejects.toThrow('not in')
  })

  it('does not silently review an unrelated merge base after a force push', async () => {
    mockApi()
      .mockResolvedValueOnce(Response.json({ ...pr, changed_files: 0 }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(Response.json({ merge_base_commit: { sha: 'other' }, files: [] }))
    await expect(githubRepository('test', 'org', 'one').followUp(12, 'old', 'abc')).rejects.toThrow(
      'full review'
    )
  })

  it('pins file reads to the reviewed head and serves patches without extra calls', async () => {
    const request = mockApi()
    request
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(
        Response.json([
          {
            filename: 'src/a.ts',
            status: 'modified',
            additions: 1,
            deletions: 1,
            patch: '@@ -21,2 +21,2 @@\n keep\n-old\n+hello'
          }
        ])
      )
      .mockResolvedValueOnce(Response.json(pr))
      .mockResolvedValueOnce(Response.json({ encoding: 'base64', content: 'aGVsbG8=' }))
    const provider = githubRepository('test', 'org', 'one').review('abc')
    expect((await provider.getPullRequestContext(12)).summary).toContain('src/a.ts')
    expect(await provider.callReadTool('read_patch', { path: 'src/a.ts' })).toBe(
      '21:  keep\n-: -old\n22: +hello'
    )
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
      diff: { leftSide: true, lines: [{ kind: 'del', oldLine: 1, newLine: null }] }
    })
    expect(files[1].diff).toEqual({ path: 'renamed', added: 0, removed: 0, lines: [] })
    expect(files[2].diff?.unavailable).toContain('no text diff')
    expect(files[3].diff?.unavailable).toContain('incomplete')
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('reports the live head without loading files for an outdated follow-up', async () => {
    const request = mockApi().mockResolvedValueOnce(Response.json(pr))
    await expect(
      githubRepository('test', 'org', 'one').followUp(12, 'base', 'old')
    ).rejects.toMatchObject({ head: 'abc' })
    expect(request).toHaveBeenCalledTimes(1)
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

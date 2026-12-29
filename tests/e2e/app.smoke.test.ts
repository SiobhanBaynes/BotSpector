import { _electron as electron, expect, test } from '@playwright/test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { PreloadApi } from '../../src/preload'

const packageVersion = (
  JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string }
).version
const escapedPackageVersion = packageVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const expectedBuildNumber = process.env.BOTSPECTOR_BUILD_NUMBER || process.env.BUILD_BUILDNUMBER
const expectedBuildId = process.env.BUILD_BUILDID
const expectedCommit =
  process.env.BOTSPECTOR_SOURCE_COMMIT ||
  process.env.SYSTEM_PULLREQUEST_SOURCECOMMITID ||
  process.env.BUILD_SOURCEVERSION

test('launches the BotSpector desktop shell', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'botspector-smoke-'))
  const executablePath = process.env.BOTSPECTOR_EXECUTABLE
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const app = await electron.launch({
    ...(executablePath ? { executablePath } : { args: ['.'] }),
    cwd: process.cwd(),
    env: {
      ...env,
      BOTSPECTOR_USER_DATA_DIR: userDataDir,
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
    }
  })

  try {
    const window = await app.firstWindow()
    await expect(window).toHaveTitle('BotSpector')
    await expect(window.locator('#root .app')).toBeVisible()
    await expect(window.locator('.brand')).toContainText('BotSpector')
    await expect(window.locator('.build-version')).toHaveText(
      new RegExp(`^v${escapedPackageVersion} · (#[0-9]+|[0-9a-fA-F]{8}\\*?|unknown)$`)
    )
    await expect(window.locator('.build-version')).toHaveAttribute(
      'title',
      /Commit ([0-9a-fA-F]{40}|unknown)/
    )
    if (expectedBuildId) {
      await expect(window.locator('.build-version')).toHaveText(
        `v${packageVersion} · #${expectedBuildId}`
      )
    }
    await expect(
      window.getByRole('navigation').getByRole('button', { name: 'Settings' })
    ).toBeVisible()

    await window.getByRole('navigation').getByRole('button', { name: 'Settings' }).click()
    const buildDetails = window.getByLabel('Build information')
    const buildValues = buildDetails.locator('dd')
    await expect(buildValues).toHaveCount(4)
    await expect(buildValues.nth(0)).toHaveText(`v${packageVersion}`)
    await expect(buildValues.nth(1)).toHaveText(/.+/)
    await expect(buildValues.nth(2)).toHaveText(
      /^([0-9a-fA-F]{40}|unknown)( \(dirty working tree\))?$/
    )
    await expect(buildValues.nth(3)).toHaveText(/.+/)
    if (expectedBuildNumber) await expect(buildValues.nth(1)).toContainText(expectedBuildNumber)
    if (expectedBuildId) await expect(buildValues.nth(1)).toContainText(`#${expectedBuildId}`)
    if (expectedCommit) await expect(buildValues.nth(2)).toContainText(expectedCommit)
    await expect(window.locator('.repository-profile-editor')).toHaveCount(0)
    await window.getByRole('button', { name: 'Add repository' }).click()
    let editor = window.locator('.repository-profile-editor')
    await expect(editor).toBeVisible()
    await expect(editor.getByLabel('Reuse PAT from')).toHaveCount(0)
    await editor.getByLabel('Nickname').fill('Web')
    await editor.getByLabel('Organization').fill('contoso')
    await editor.getByLabel('Project').fill('DillonWay')
    await editor.getByLabel('Repository').fill('web-app')
    await editor.getByLabel('Your identity').fill('Siobhan Web')
    await editor.getByLabel('Personal Access Token').fill('web-credential-for-smoke-test')
    await editor.getByRole('button', { name: 'Save repository' }).click()

    const repositorySelector = window.locator('#active-repository')
    await expect(repositorySelector.locator('option')).toHaveText(['Web'])
    await expect(repositorySelector.locator('option:checked')).toHaveText('Web')
    const webProfileId = await repositorySelector.inputValue()
    await expect(
      window.locator('.repository-profile-row').filter({ hasText: 'Web' })
    ).toContainText('PAT saved')
    await expect(window.locator('.repository-profile-editor')).toHaveCount(0)

    const webProfile = window.locator('.repository-profile-item').filter({ hasText: 'Web' })
    await expect(webProfile.locator('.repository-profile-details')).toContainText('Siobhan Web')
    await webProfile.getByRole('button', { name: 'Edit' }).click()
    await expect(webProfile.locator('.repository-profile-editor')).toBeVisible()
    await expect(webProfile.getByLabel('Reuse PAT from')).toHaveCount(0)
    await expect(webProfile.getByLabel('Your identity')).toHaveValue('Siobhan Web')
    await webProfile.getByRole('button', { name: 'Close' }).click()
    await expect(webProfile.locator('.repository-profile-editor')).toHaveCount(0)

    await window.getByRole('button', { name: 'Add repository' }).click()
    editor = window.locator('.repository-profile-editor')
    const patSource = editor.getByLabel('Reuse PAT from')
    await expect(patSource.locator('option')).toHaveText([
      'Enter a new PAT',
      'Web (contoso/DillonWay/web-app)'
    ])
    await patSource.selectOption(webProfileId)
    await expect(editor.getByLabel('Personal Access Token')).toBeDisabled()
    await editor.getByRole('button', { name: 'Cancel' }).click()
    await window.getByRole('button', { name: 'Add repository' }).click()
    await expect(patSource).toHaveValue('')
    await expect(editor.getByLabel('Personal Access Token')).toBeEnabled()
    await editor.getByLabel('Personal Access Token').fill('discarded-manual-smoke-credential')
    await patSource.selectOption(webProfileId)
    await expect(editor.getByLabel('Personal Access Token')).toHaveValue('')
    await patSource.selectOption('')
    await expect(editor.getByLabel('Personal Access Token')).toBeEnabled()
    await patSource.selectOption(webProfileId)
    await editor.getByLabel('Nickname').fill('API')
    await editor.getByLabel('Organization').fill('contoso')
    await editor.getByLabel('Project').fill('DillonWay')
    await editor.getByLabel('Repository').fill('api')
    await editor.getByLabel('Your identity').fill('Siobhan API')
    await editor.getByRole('button', { name: 'Save repository' }).click()

    await expect(repositorySelector.locator('option')).toHaveText(['API', 'Web'])
    await repositorySelector.selectOption({ label: 'API' })
    await expect(repositorySelector.locator('option:checked')).toHaveText('API')
    const apiProfileId = await repositorySelector.inputValue()

    const apiProfile = window.locator('.repository-profile-item').filter({ hasText: 'API' })
    await apiProfile.getByRole('button', { name: 'Edit' }).click()
    await expect(apiProfile.getByLabel('Your identity')).toHaveValue('Siobhan API')
    await apiProfile.getByRole('button', { name: 'Close' }).click()
    await webProfile.getByRole('button', { name: 'Edit' }).click()
    await expect(webProfile.getByLabel('Your identity')).toHaveValue('Siobhan Web')
    await webProfile.getByLabel('Personal Access Token').fill('rotated-web-smoke-credential')
    await webProfile.getByRole('button', { name: 'Save repository' }).click()
    await expect(webProfile.locator('.repository-profile-editor')).toHaveCount(0)

    const stored = JSON.parse(readFileSync(join(userDataDir, 'secrets.json'), 'utf8')) as Record<
      string,
      string
    >
    const copiedPats = await app.evaluate(
      ({ safeStorage }, { stored, webId, apiId }) => {
        return {
          web: safeStorage.decryptString(Buffer.from(stored[`adoPat:${webId}`], 'base64')),
          api: safeStorage.decryptString(Buffer.from(stored[`adoPat:${apiId}`], 'base64')),
          encrypted: !JSON.stringify(stored).includes('web-credential-for-smoke-test')
        }
      },
      { stored, webId: webProfileId, apiId: apiProfileId }
    )
    expect(copiedPats).toEqual({
      web: 'rotated-web-smoke-credential',
      api: 'web-credential-for-smoke-test',
      encrypted: true
    })

    const invalidCopies = await window.evaluate(async () => {
      const api = (globalThis as typeof globalThis & { api: PreloadApi }).api
      const input = {
        nickname: 'No PAT',
        adoOrg: 'contoso',
        adoProject: 'DillonWay',
        adoRepo: 'no-pat',
        myIdentity: ''
      }
      const created = await api.saveRepositoryProfile(null, input)
      if (!created.ok) throw new Error(created.error)
      const source = created.data.repositoryProfiles.find(
        (profile) => profile.nickname === 'No PAT'
      )
      if (!source) throw new Error('Missing test profile')
      const copyInput = {
        ...input,
        nickname: 'Invalid copy',
        adoRepo: 'invalid-copy',
        patSourceProfileId: source.id
      }
      const missingPat = await api.saveRepositoryProfile(null, copyInput)
      const removed = await api.deleteRepositoryProfile(source.id)
      if (!removed.ok) throw new Error(removed.error)
      const deletedSource = await api.saveRepositoryProfile(null, copyInput)
      const conflictingPat = await api.saveRepositoryProfile(null, {
        ...copyInput,
        pat: 'conflicting-smoke-credential'
      })
      const settings = await api.getSettings()
      if (!settings.ok) throw new Error(settings.error)
      return { missingPat, deletedSource, conflictingPat, settings: settings.data }
    })
    expect(invalidCopies.missingPat).toEqual({
      ok: false,
      error: 'The selected repository profile has no available PAT to copy.'
    })
    expect(invalidCopies.deletedSource).toEqual({
      ok: false,
      error: 'The repository profile selected for PAT reuse no longer exists.'
    })
    expect(invalidCopies.conflictingPat).toEqual({
      ok: false,
      error: 'Choose an existing PAT or enter a new PAT, not both.'
    })
    expect(invalidCopies.settings.repositoryProfiles.map((profile) => profile.nickname)).toEqual([
      'API',
      'Web'
    ])
    expect(JSON.stringify(invalidCopies.settings)).not.toContain('web-credential-for-smoke-test')

    await app.evaluate(() => {
      const pull = {
        number: 42,
        node_id: 'pr-node',
        title: 'GitHub change',
        user: { login: 'author' },
        state: 'open',
        draft: false,
        requested_reviewers: [{ login: 'reviewer' }],
        html_url: 'https://github.com/org/site/pull/42',
        updated_at: '2026-01-01T00:00:00Z',
        head: { ref: 'topic', sha: 'abc' },
        base: { ref: 'main', sha: 'def' },
        changed_files: 1
      }
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input))
        if (url.origin !== 'https://api.github.com') throw new Error('Unexpected API host')
        if (url.pathname === '/graphql') {
          const { query } = JSON.parse(String(init?.body))
          if (query.startsWith('mutation ChangeDraft')) {
            pull.draft = query.includes('convertPullRequestToDraft')
            return Response.json({ data: { update: { pullRequest: { isDraft: pull.draft } } } })
          }
          if (JSON.parse(String(init?.body)).query.startsWith('mutation')) {
            return Response.json({ data: { update: { thread: { isResolved: true } } } })
          }
          return Response.json({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    nodes: [
                      {
                        id: 'thread',
                        isResolved: false,
                        isOutdated: false,
                        comments: { nodes: [{ id: 'comment' }] }
                      }
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null }
                  }
                }
              }
            }
          })
        }
        if (url.pathname === '/repos/org/site/pulls/comments/8')
          return Response.json({ node_id: 'comment' })
        if (url.pathname === '/user') return Response.json({ login: 'reviewer' })
        if (url.pathname === '/user/repos' && url.searchParams.get('affiliation') === 'owner')
          return Response.json([{ full_name: 'reviewer/personal' }])
        if (
          url.pathname === '/user/repos' &&
          url.searchParams.get('affiliation') === 'owner,organization_member'
        )
          return Response.json([
            { full_name: 'reviewer/personal' },
            { full_name: 'org/site' },
            { full_name: `org/${'long-name-'.repeat(9)}` }
          ])
        if (
          url.pathname === '/repos/org/site/issues/42/comments' ||
          url.pathname === '/repos/org/site/pulls/42/reviews'
        )
          return Response.json([])
        if (url.pathname === '/repos/org/site/pulls/42/comments')
          return Response.json([
            {
              id: 8,
              node_id: 'comment',
              body: 'Why?',
              path: 'example.ts',
              line: 1,
              user: { login: 'reviewer' },
              created_at: '2026-01-02T00:00:00Z'
            }
          ])
        if (url.pathname === '/repos/org/site/pulls/42/comments/8/replies')
          return Response.json({
            id: 9,
            body: 'Because',
            user: { login: 'author' },
            created_at: '2026-01-03T00:00:00Z'
          })
        if (url.pathname === '/repos/org/site/pulls/42') {
          if (init?.method === 'PATCH') pull.state = JSON.parse(String(init.body)).state
          return Response.json(pull)
        }
        if (url.pathname === '/repos/org/site/pulls/42/files')
          return Response.json([
            {
              filename: 'example.ts',
              status: 'added',
              additions: 1,
              deletions: 0,
              patch: '@@ -0,0 +1 @@\n+hello'
            }
          ])
        if (url.pathname === '/repos/org/site/pulls')
          return Response.json(
            (url.searchParams.get('state') ?? 'open') === pull.state ? [pull] : []
          )
        throw new Error(`Unexpected request: ${url.pathname}`)
      }
    })
    await window.getByRole('button', { name: 'Add repository' }).click()
    await editor.getByLabel('Provider').selectOption('github')
    await expect(editor.getByLabel('Reuse PAT from')).toHaveCount(0)
    await editor.getByLabel('GitHub personal access token').fill('github-smoke-credential')
    await editor.getByRole('button', { name: 'Load repositories' }).click()
    const options = editor.getByLabel('Select repository').locator('option')
    await expect(options).toHaveText(['Choose a repository', 'reviewer/personal'])
    await editor.getByLabel('Include organisation repositories').check()
    await expect(options).toHaveCount(4)
    expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await editor.getByLabel('Select repository').selectOption('org/site')
    await editor.getByRole('button', { name: 'Save repository' }).click()
    await repositorySelector.selectOption({ label: 'GitHub: site' })
    await expect(repositorySelector.locator('option:checked')).toHaveText('GitHub: site')
    const queue = await window.evaluate(() =>
      (globalThis as typeof globalThis & { api: PreloadApi }).api.listPullRequests()
    )
    expect(queue).toMatchObject({
      ok: true,
      data: [
        {
          adoPrId: 42,
          title: 'GitHub change',
          headCommit: 'abc',
          unresolvedCommentCount: 1,
          githubReviewers: { requested: ['reviewer'] }
        }
      ]
    })
    if (!queue.ok) throw new Error(queue.error)
    const states = await window.evaluate(async (id) => {
      const api = (globalThis as typeof globalThis & { api: PreloadApi }).api
      const draft = await api.changeGitHubState(id, 'abc', 'draft')
      const ready = await api.changeGitHubState(id, 'abc', 'ready')
      const close = await api.changeGitHubState(id, 'abc', 'close')
      const active = await api.listCachedPullRequests()
      const closed = await api.listClosedGitHubPrs()
      const reopen = await api.changeGitHubState(id, 'abc', 'reopen')
      return { draft, ready, close, active, closed, reopen }
    }, queue.data[0].id)
    expect(states).toMatchObject({
      draft: { ok: true, data: { isDraft: true } },
      ready: { ok: true, data: { isDraft: false } },
      close: { ok: true, data: { status: 'closed' } },
      active: { ok: true, data: [] },
      closed: { ok: true, data: [{ id: queue.data[0].id }] },
      reopen: { ok: true, data: { status: 'active' } }
    })
    const replies = await window.evaluate(async (id) => {
      const api = (globalThis as typeof globalThis & { api: PreloadApi }).api
      const comments = await api.getPrComments(id)
      if (!comments.ok) throw new Error(comments.error)
      return api.replyToPrComment(id, comments.data[0].id, 'Because')
    }, queue.data[0].id)
    expect(replies).toMatchObject({
      ok: true,
      data: [
        {
          id: 'inline:8',
          status: 'active',
          comments: [{ content: 'Why?' }, { content: 'Because' }]
        }
      ]
    })
    expect(
      await window.evaluate(
        (id) =>
          (globalThis as typeof globalThis & { api: PreloadApi }).api.setGitHubThreadStatus(
            id,
            'inline:8',
            'fixed'
          ),
        queue.data[0].id
      )
    ).toEqual({ ok: true, data: null })
    const files = await window.evaluate(
      (id) => (globalThis as typeof globalThis & { api: PreloadApi }).api.getChangedFiles(id),
      queue.data[0].id
    )
    expect(files).toMatchObject({
      ok: true,
      data: [
        {
          path: 'example.ts',
          changeType: 'add',
          diff: { lines: [{ kind: 'add', newLine: 1, text: 'hello' }] }
        }
      ]
    })
  } finally {
    await app.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

# BotSpector 🕵️

Your slightly nosy PR sidekick. A desktop app (Electron + React + TypeScript) that
snoops through pull requests from GitHub and Azure DevOps repositories and reviews each one
with a GitHub Copilot–powered agent. Findings are grouped into
**Blocking / High / Medium / Low / Nit**, each with its own ID and status, and can
be expanded, explained, drafted into a comment, and posted back to the PR.

## Finding status

Findings start **Open**. Before posting you can **Resolve** a fixed issue or
**Dismiss** a finding that needs no action. **Reopen** brings either back.
**Posted** is a separate badge, not a decision. Once linked, a finding follows
its conversation on GitHub or Azure DevOps. Closing or reopening the thread
updates the finding. **Fix verified** is a recommendation, not a resolution.

## Follow-up reviews

On GitHub and Azure DevOps, the review button defaults to **Follow-up review**
when the PR has new commits or the author replies to an open finding since
your last review. With no new commits, it checks the conversations against the
current code without running another full review. Your own replies don't
trigger a follow-up. Use the arrow beside the button to choose **Full review**
instead. Follow-up keeps existing findings and drafts, checks unresolved
comments you posted from BotSpector (even without replies), and looks for new
issues in changes since the last review. A panel uses its first model to check
comments once, then each model reviews the changes. When the diff alone
doesn't answer a question, the agent can look up related implementations
and tests at the reviewed commit before giving a verdict or drafting a reply.

The results and explanations are saved in review history. Nothing is resolved
automatically. Choose **Reply** on a current follow-up to draft a response
using the reviewed changes, original conversation and review skill instructions.
If the PR has new commits, run **Follow-up review** again to draft against
the latest code, or write your own reply.
You can edit the draft or start typing your own reply while it loads. Only
**Post reply** sends it to the original thread, without resolving it.

In the latest follow-up results, choose **Resolve** beside a
verified fix, or **Resolve all verified fixes** to confirm several conversations
at once. These actions update the threads on GitHub or Azure DevOps.

## Finding lines

For GitHub and Azure DevOps, BotSpector gives Copilot numbered diffs and
checks code-specific findings against the reviewed commit. If a line is
missing or invalid, Copilot can make a follow-up request to locate it.
File-wide findings can stay unanchored.

When you open a PR or its head changes, BotSpector automatically checks
missing or outdated lines on open findings, including those
kept from earlier reviews. This can use additional Copilot requests.
It keeps your drafts and never posts or signs off a review. If no reliable
match is found, **Choose in Files** lets you pick a line yourself.

## How it works

The review agent gets PR context and read-only tools from a repository provider.
Signing in to GitHub
Copilot selects the review backend, not a GitHub repository connection.

- **GitHub Copilot** is the review model backend. You sign in once via the GitHub
  OAuth **device flow** (no API key), and pick from the latest Claude / GPT models.
- **GitHub.com** uses Octokit to read open PRs, patches and files
  at the reviewed commit. Use **Files** to browse diffs, explain changes or start
  a chat about a file. From a finding, **View code** reads its anchored commit
  and **Show in Files** jumps to the current PR diff. Refresh the PR to reload
  changes. GitHub may omit patches for binary or large files.
  **Comments** groups GitHub review summaries and their threads under a
  collapsible header showing the decision and unresolved count. Standalone
  comments stay separate.
  **Reply** posts to an inline thread; **Post PR comment** adds a new top-level
  comment, since GitHub does not thread general comments. Both require
  **Pull requests: Read and write**. Reading discussions, explaining comments
  and creating local findings only require read access.
  With write access, **Post now** immediately sends a saved draft to the finding's
  line (or file if no line is specified). BotSpector checks the reviewed commit
  and diff first. Refresh the PR if the head changed.
  Findings without a changed file cannot be posted inline. Use
  **Resolve** or **Reopen** in Comments to change an inline conversation's
  status. Checking a fix with Copilot does not resolve it automatically.
  **Submit GitHub review** lets you comment, approve or request changes.
  Choose **Add to review** on a saved inline draft to queue it locally, or
  tick it in the review form. **Remove from review** keeps the draft.
  **Queue all** selects all eligible drafts. BotSpector remembers the queue
  across restarts and new commits. **Continue GitHub review** reopens it.
  If a queued comment no longer has a valid line, choose a new one or remove
  it from the queue before submitting. The review
  summary updates with the number of selected comments until you edit it.
  If you already have a pending GitHub review, BotSpector shows its summary
  and comments. Tick **Submit this pending review** to publish them together
  with your selected drafts. Otherwise finish it on GitHub and click **Reload
  review**. If submission is interrupted, reload to check what GitHub saved
  before retrying. Matching pending comments are not added twice.
  Check the selected comments, locations and commit
  before confirming. GitHub receives one review. Unchecked drafts stay local;
  file-only comments must be posted individually. On your own PRs and drafts
  you can only comment.
  The queue shows approvals and unresolved review threads. **My review requested**
  filters direct requests to your GitHub account. Open a PR to see reviewer
  decisions and outstanding user and team requests, convert it to a draft,
  mark it ready, or close it. Use **Show closed PRs** to find unmerged PRs to
  reopen. GitHub permissions and repository rules apply.

  To use **Open in OpenCode**, select a local checkout in the repository
  settings. Both fetch and push URLs for `origin` must match the GitHub
  repository (HTTPS or SSH). BotSpector uses Git's own authentication for
  fetches and pushes, not the review token. Fork PRs can be worked on locally,
  but BotSpector only publishes to branches in the configured repository.

- **Azure DevOps** is accessed through the official Microsoft
  [`@azure-devops/mcp`](https://github.com/microsoft/azure-devops-mcp) MCP server,
  spawned by the app and authenticated with a **Personal Access Token (PAT)**.
- **SQLite** (better-sqlite3) stores PRs, reviews, findings, and comment drafts.
- Secrets (per-repository PATs + GitHub token) are encrypted at rest with Electron `safeStorage`.

## Prerequisites

- Node.js 24.15+ (24.x) and npm, matching CI
- A GitHub account with a Copilot subscription
- A GitHub fine-grained PAT with **Contents: Read** and **Pull requests: Read**
  for the selected repositories, or an Azure DevOps PAT with **Code: Read**
  and **Pull Request: Read** scopes

## Run

In VS Code, run `npm install` once, then press **F5** with **BotSpector (Electron)**
selected. On macOS, the debug build uses Electron's bundled Node runtime
so VS Code doesn't need npm on its PATH. F5 debugs the Electron main process and uses
`~/.botspector-dev` for separate settings and review history, so sign in and add
your repository on first launch. Restart debugging to pick up code changes.

```bash
npm install      # installs deps and rebuilds better-sqlite3 for Electron
npm run dev      # launch in development
npm run build    # production bundle
npm run package  # build a distributable (electron-builder)
```

## Test

```bash
npm test              # run the unit suite once
npm run test:watch    # rerun affected tests while editing
npm run typecheck     # check main, renderer, and test TypeScript
```

## Build identity

Every app bundle embeds the version from `package.json`, its source commit, and its UTC build time.
GitHub Actions builds include the workflow run number, attempt, and ID. Azure Pipelines builds
retain their pipeline build number and ID. Local builds use a timestamped
`local-*` build number and show `*` beside the commit when the working tree was dirty. The compact
version is always visible in the sidebar, with complete details under **Settings → Diagnostics**.

## CI and releases

GitHub Actions runs formatting, linting, typechecks, unit coverage, dependency auditing,
secret scanning, and a production build on pull requests to `main` and pushes to `main`.
It also packages and smoke-tests unsigned macOS and Windows applications and uploads
test results, coverage, and installers as workflow artifacts.

`main` requires all three CI checks, one approval from someone other than the author,
and resolved review conversations. New commits dismiss stale approvals. Administrators
cannot bypass protection, and force pushes and branch deletion are blocked.

Releases run for `v*` tags. The tag must match `package.json` and point to a commit
already on `main`. All quality gates run again before macOS x64/arm64 and Windows x64
packages are built, smoke-tested, and uploaded as workflow artifacts.
After all platform builds pass, their installers and blockmaps are attached to a
GitHub Release for that tag. The release stays a draft until every asset upload
finishes. Only this publishing job has repository write permission.
Automatic publishing by electron-builder remains disabled.

Unsigned releases are enabled by setting the repository variable
`RELEASE_SIGNING_ENABLED` to `false` under **Settings → Secrets and variables →
Actions → Variables**. These builds need no signing certificates or secrets.
Download installers from the repository's **Releases** page. Unsigned releases are
labelled **unsigned** and include a security warning.
macOS Gatekeeper may block the app because it is not signed or notarized, and Windows
may show an unknown-publisher or SmartScreen warning. Only run builds you trust.

You can also select **Actions → Release → Run workflow** to build and test unsigned
installers without creating a version tag. Manual runs always produce unsigned
`BotSpector-unsigned-*` workflow artifacts; they do not publish a GitHub Release,
execute signing jobs, or require the release environment.

To enable signed tag releases later, add these secrets to the GitHub **release** environment under
**Settings → Environments → release**:

- `MAC_CERTIFICATE_BASE64`: base64-encoded Developer ID Application P12.
- `MAC_CERTIFICATE_PASSWORD`: password for that P12.
- `APPLE_API_KEY_BASE64`: base64-encoded App Store Connect P8 key.
- `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`: the notarization key ID and issuer.
- `WINDOWS_CERTIFICATE_BASE64`: base64-encoded Windows code-signing PFX.
- `WINDOWS_CERTIFICATE_PASSWORD`: password for that PFX.

Then set the repository variable `RELEASE_SIGNING_ENABLED` to `true`.
Signing secrets are never used by PR workflows or unsigned release jobs.
Missing credentials, invalid signatures, or failed notarization stop a signed release;
there is no automatic unsigned fallback when signing is enabled.
Tag releases fail if the variable is missing or is not exactly `true` or `false`.
The release environment accepts only `v*` tags. Certificates and keys from Azure secure
files must be reconfigured manually; do not commit them or paste them into PRs.

Merge a version change through a PR, then tag the tested `main` commit:

```bash
git switch main
git pull --ff-only origin main
git tag v0.1.0  # must match the version in package.json
git push origin v0.1.0
```

The files under `.azdo/` are retained for the existing Azure repository, not executed
by GitHub Actions. Azure PRs, branch policies, and secure files remain in Azure.

## First-time setup (in the app)

1. Open **Settings**.
2. Click **Sign in to GitHub Copilot** and enter the shown code at the URL.
3. Pick a **model** (latest Claude / GPT).
4. Under **Repositories**, add a named profile and choose a provider:
   - **GitHub**: enter the repository PAT, click **Load repositories** and select
     a repository, or enter its owner and name directly. The picker defaults to
     repositories you own. Tick **Include organisation repositories** to also list
     repositories from organisations you belong to. Save to verify access
     and detect your GitHub login.
   - **Azure DevOps**: enter the organization, project, repository, identity
     and PAT, then save.
5. Go to **Pull requests**, Refresh, open a PR, and click **Review this PR**.

Add more repository profiles in **Settings**, then switch the active repository from the sidebar.
Each profile keeps its identity, PAT, pull requests, and review history separate. When adding a
new Azure DevOps repository, choose **Reuse PAT from** to copy a saved Azure DevOps PAT, or enter a new PAT.
Only profiles with a saved PAT are offered. The copy is encrypted separately when you save;
changing or removing the original profile does not change the new profile's PAT. Ensure the
reused PAT grants access to the new repository.

## Notes

- The GitHub Copilot endpoints used here are the same ones editors use and are
  undocumented. Keep reviews user-initiated (per-PR) to stay within normal use.

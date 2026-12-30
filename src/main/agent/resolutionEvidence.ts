import { createTwoFilesPatch } from 'diff'

export interface ResolutionFileVersion {
  path: string
  before: string
  after: string
}

const MAX_EVIDENCE_FILES = 20
const MAX_FILE_CHARS = 6000
const MAX_TOTAL_CHARS = 30000

function normalizedPath(path: string): string {
  return path.replace(/^\/+/, '')
}

export function buildResolutionEvidence(
  files: (ResolutionFileVersion | { path: string; patch: string })[],
  primaryPath: string | null,
  primaryLine?: number | null
): string {
  const primary = primaryPath ? normalizedPath(primaryPath) : null
  const uniqueFiles = new Map<string, (typeof files)[number]>()
  for (const file of files) {
    const path = normalizedPath(file.path)
    if (path && !uniqueFiles.has(path)) uniqueFiles.set(path, { ...file, path })
  }

  const ordered = [...uniqueFiles.values()]
    .filter((file) => 'patch' in file || file.before !== file.after)
    .sort((left, right) => {
      if (left.path === primary) return -1
      if (right.path === primary) return 1
      return left.path.localeCompare(right.path)
    })

  const sections: string[] = []
  let usedChars = 0
  for (const file of ordered.slice(0, MAX_EVIDENCE_FILES)) {
    const patch =
      'patch' in file
        ? `--- a/${file.path}\n+++ b/${file.path}\n${file.patch}`
        : createTwoFilesPatch(
            `a/${file.path}`,
            `b/${file.path}`,
            file.before,
            file.after,
            'base',
            'head',
            { context: 3 }
          )
    // Follow-up patches are numbered. Centre large files on the previous comment,
    // even when its exact line has since moved or disappeared.
    let start = 0
    if (primaryLine && file.path === primary && patch.length > MAX_FILE_CHARS) {
      let distance = Infinity
      for (const match of patch.matchAll(/^(\d+): /gm)) {
        const next = Math.abs(Number(match[1]) - primaryLine)
        if (next >= distance) continue
        distance = next
        start = Math.max(
          0,
          Math.min(match.index - MAX_FILE_CHARS / 2, patch.length - MAX_FILE_CHARS)
        )
      }
    }
    const section =
      patch.length > MAX_FILE_CHARS
        ? `${start ? `--- ${file.path} (excerpt)\n...` : ''}${patch.slice(start, start + MAX_FILE_CHARS)}\n... (file diff truncated)`
        : patch
    if (usedChars + section.length > MAX_TOTAL_CHARS) break
    sections.push(section)
    usedChars += section.length
  }

  if (sections.length < ordered.length) {
    sections.push(`... (${ordered.length - sections.length} changed file diff(s) omitted)`)
  }
  return sections.join('\n\n')
}

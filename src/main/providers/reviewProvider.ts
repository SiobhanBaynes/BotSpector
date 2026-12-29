import type { ToolDefinition } from '../copilot/client'
import type { FileDiff } from '../../shared/types'

export interface ReviewProvider {
  name: string
  followUpPaths?: ReadonlySet<string>
  getDiff?(path: string): Promise<FileDiff>
  getPullRequestContext(prNumber: number): Promise<{ summary: string }>
  listReadTools(): Promise<ToolDefinition[]>
  callReadTool(name: string, args: Record<string, unknown>): Promise<string>
}

export interface ReviewChanges {
  paths: string[]
  getDiff(path: string): Promise<FileDiff>
}

export interface FollowUpChanges {
  current: ReviewChanges
  delta: ReviewChanges
  readFile(path: string): Promise<string>
}

export function followUpProvider(
  name: string,
  base: string,
  head: string,
  changes: FollowUpChanges
): ReviewProvider {
  const { delta, current } = changes
  return {
    name,
    followUpPaths: new Set(delta.paths.map((path) => path.replace(/^\/+/, ''))),
    async getPullRequestContext() {
      return {
        summary: `Follow-up review: ${base} to ${head}. Only report NEW issues introduced by the changes below. Use read_patch to inspect changes since the previous review. Use read_file for context only. Do not repeat previous findings.\n${delta.paths.join('\n')}`
      }
    },
    async listReadTools() {
      return [
        patchTool,
        {
          name: 'read_file',
          description: 'Read a text file at the current PR head for context.',
          parameters: patchTool.parameters
        }
      ]
    },
    async callReadTool(tool, { path }) {
      if (typeof path !== 'string' || !path) throw new Error('Specify a file path.')
      if (tool === 'read_patch') return numberedPatch(await delta.getDiff(path))
      if (tool === 'read_file') return changes.readFile(path)
      throw new Error(`Unsupported follow-up tool: ${tool}`)
    },
    // An inline comment must fit the actual PR diff, not just the incremental patch.
    getDiff: current.getDiff
  }
}

export const patchTool: ToolDefinition = {
  name: 'read_patch',
  description: 'Read a numbered patch. Use the number before the colon for finding lines.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path']
  }
}

export function numberedPatch(diff: FileDiff): string {
  if (diff.unavailable) throw new Error(diff.unavailable)
  return diff.lines
    .map((row) => {
      if (row.kind === 'gap') return '...'
      const line = diff.leftSide ? row.oldLine : row.newLine
      const sign = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '
      return `${line ?? '-'}: ${sign}${row.text}`
    })
    .join('\n')
}

export function validFindingLine(diff: FileDiff, line: number | null): line is number {
  return (
    !diff.unavailable &&
    line != null &&
    Number.isInteger(line) &&
    line > 0 &&
    diff.lines.some((row) => (diff.leftSide ? row.oldLine : row.newLine) === line)
  )
}
export class PullRequestHeadChanged extends Error {
  constructor(readonly head: string) {
    super('The PR changed while loading. Refresh and try again.')
  }
}

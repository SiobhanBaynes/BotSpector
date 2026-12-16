import type { ToolDefinition } from '../copilot/client'
import type { FileDiff } from '../../shared/types'

export interface ReviewProvider {
  name: string
  getDiff?(path: string): Promise<FileDiff>
  getPullRequestContext(prNumber: number): Promise<{ summary: string }>
  listReadTools(): Promise<ToolDefinition[]>
  callReadTool(name: string, args: Record<string, unknown>): Promise<string>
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

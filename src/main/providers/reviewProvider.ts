import type { ToolDefinition } from '../copilot/client'

export interface ReviewProvider {
  name: string
  getPullRequestContext(prNumber: number): Promise<{ summary: string }>
  listReadTools(): Promise<ToolDefinition[]>
  callReadTool(name: string, args: Record<string, unknown>): Promise<string>
}

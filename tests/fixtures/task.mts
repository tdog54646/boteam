import type { AgentTask } from '../../desktop/adapters/types.mts'

// Workspace-backed runs also carry the identity of the selected chat member.
export type WorkspaceTask = AgentTask & {
  bot: AgentTask['bot'] & { id: string; name: string; ordinary?: boolean; provider: string }
}

type BotItem = import('../../shared/contracts/bot-items.mts').BotItem
type Receipt = Pick<BotItem, 'id' | 'number' | 'title' | 'status' | 'version'>

// The host tool interface is shared by unrelated tools. The built-in bot_item
// tool returns full details for reads and a receipt for writes.
export interface WorkspaceItemTool extends NonNullable<AgentTask['itemTool']> {
  definition: {
    name: string
    inputSchema: { properties: { action: { enum: string[] }; questions: object } }
  }
  call(input: { action: 'list' } & Record<string, unknown>): Promise<BotItem[]>
  call(input: { action: 'get' } & Record<string, unknown>): Promise<BotItem>
  call(input: Record<string, unknown>): Promise<Receipt>
}

export type ItemTask = Omit<WorkspaceTask, 'itemTool'> & { itemTool: WorkspaceItemTool }

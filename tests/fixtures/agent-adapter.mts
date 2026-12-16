import type { FixtureFields } from './partial.mts'
import type { AgentAdapter } from '../../desktop/adapters/types.mts'

// Tests supply only the capabilities their workspace exercises. Keep the
// original object so a test can swap handlers between turns or after restart.
export function fixtureAdapter(adapter: FixtureFields<Omit<AgentAdapter, 'run'>> & Partial<Pick<AgentAdapter, 'run'>>): AgentAdapter {
  return adapter as AgentAdapter
}

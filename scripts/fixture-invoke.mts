import type { Page } from '@playwright/test'
import type { CommandRequest, Invoke } from '../shared/ipc.mts'

// Look up the current renderer on each call, including after an app restart.
// Keep Invoke's overloads at call sites while passing one serializable tuple to Playwright.
export function fixtureInvoke(page: () => Page): Invoke {
  return ((...args: CommandRequest) =>
    page().evaluate(request => window.boteam.invoke(...request), args)) as Invoke
}

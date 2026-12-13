import type { ChildProcess } from 'node:child_process'

// The child's error handler reports startup failures. Always wait for stdio to
// close too, even after an error, before removing the temporary profile.
export function whenProcessClosed(child: Pick<ChildProcess, 'once'>, onClose: () => void) {
  return new Promise<void>(resolve => {
    child.once('close', () => {
      onClose()
      resolve()
    })
  })
}

export function closeServer(server: { close(callback: () => void): unknown; closeAllConnections?(): void }) {
  return new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

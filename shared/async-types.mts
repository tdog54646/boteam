// Hosts may answer synchronously. The IPC caller always receives the resolved result.
export type Awaitable<T> = T | Promise<T>
export type ReplyOf<F extends (...args: never[]) => unknown> = Awaited<ReturnType<F>>

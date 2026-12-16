// Unit tests exercise one capability at a time. Check the supplied fields against
// the receiving API, while allowing unrelated branches of a fixture to be absent.
type FixtureResult<R> = R extends Promise<infer V> ? Promise<FixtureFields<V>>
  : R extends void ? void : FixtureFields<R>

export type FixtureFields<T> = T extends (...args: infer A) => infer R ? (...args: A) => FixtureResult<R>
  : T extends readonly (infer E)[] ? readonly FixtureFields<E>[]
  : T extends object ? { [K in keyof T]?: FixtureFields<T[K]> }
  : T

export function partial<T>(fields: FixtureFields<NoInfer<T>>): T {
  return fields as T
}

// Use only on disposable mocks whose methods a test replaces between steps.
export function mutable<T>(fixture: T): { -readonly [K in keyof T]: T[K] } {
  return fixture
}

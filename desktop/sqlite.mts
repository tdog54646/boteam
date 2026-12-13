import type { DatabaseSync, StatementSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'

export type RawRow = Record<string, SQLOutputValue>
export type SqlBindings = SQLInputValue[] | [named: Record<string, SQLInputValue>, ...positional: SQLInputValue[]]

// Bind one row type to the query. Node exposes the same positional / named
// overloads for every operation and returns undefined for an empty get().
export interface Statement<Row extends object = RawRow> {
  get(...args: SqlBindings): Row | undefined
  all(...args: SqlBindings): Row[]
  iterate(...args: SqlBindings): NodeJS.Iterator<Row>
  run(...args: SqlBindings): ReturnType<StatementSync['run']>
}

export function prepare<Row extends object = RawRow>(db: DatabaseSync, sql: string) {
  return db.prepare(sql) as unknown as Statement<Row>
}

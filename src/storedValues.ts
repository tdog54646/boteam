import { isRecord } from "../shared/guards.mts";

export function readStoredObject(key: string): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) || "null");
    return isRecord(data) ? data : {};
  } catch {
    return {};
  }
}

export function booleanFlags(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(
    (field): field is [string, boolean] => typeof field[1] === "boolean",
  ));
}

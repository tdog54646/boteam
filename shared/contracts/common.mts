export type LocalePair = [zh: string, en: string]
export type Labels = Record<string, LocalePair>

export interface ChatRef { chatId: string }
export type SentMessage = ChatRef & { messageId: string }

export interface NamedEntity {
  id: string
  name: string
}

// Object projections (including spreads) retain their exact keys and can be
// passed to consumers of plain records without adding an open index signature.
export type FieldsOf<T> = { [K in keyof T]: T[K] }

// These are the only writes safe to reuse. SQLite retains the last bound
// values, so keep message bodies, launch settings and credentials out.
export const turnMetadata = {
  touchChat: 'UPDATE chats SET updatedAt=? WHERE id=?',
  reserveReply: "INSERT INTO messages(id,chatId,botId,author,name,text,createdAt,recipients,taskId) VALUES(?,?,?,'bot',?,'',?,'[]',?)",
  claim: "UPDATE tasks SET status='running',error='',completedAt=NULL WHERE id=? AND status=?",
  start: 'UPDATE tasks SET startedAt=? WHERE id=?',
  complete: "UPDATE tasks SET status='done',approval=NULL,completedAt=? WHERE id=?",
} as const

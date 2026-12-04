export function sidebarBotChats(sideChats, botWork = [], showAll = false) {
  const rows = sideChats.filter(chat => !chat.archived).map(chat => ({chat}));
  const assignedChats = new Set();
  for (const work of botWork) {
    if (work.scope === "direct") assignedChats.add(work.childChatId);
    else if (work.scope === "group" && work.targetChat && !work.targetChat.archived) rows.push({work});
  }
  const activityTime = row => row.chat?.updatedAt || row.work?.createdAt || "";
  rows.sort((a, b) => activityTime(b).localeCompare(activityTime(a)) ||
    (b.chat?.creationOrder || 0) - (a.chat?.creationOrder || 0));
  let regularCount = 0;
  const compact = rows.filter(({chat, work}) => {
    if (work ? work.unread : chat.unread && assignedChats.has(chat.id)) return true;
    return ++regularCount <= 5;
  });
  return {rows: showAll ? rows : compact, hasMore: compact.length < rows.length};
}

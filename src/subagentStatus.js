const labels = {
  pendingInit: ["等待启动", "Starting"],
  running: ["运行中", "Running"],
  dispatched: ["已派发", "Dispatched"],
  unconfirmed: ["状态待确认", "Unconfirmed"],
  completed: ["已完成", "Completed"],
  interrupted: ["已中断", "Interrupted"],
  errored: ["失败", "Failed"],
  shutdown: ["已关闭", "Closed"],
  notFound: ["未找到", "Not found"],
};

export const activeAgentStates = new Set(["pendingInit", "running"]);
export const isAgentStatus = status => Object.hasOwn(labels, status);
export const subagentKey = (botId, agentId) => JSON.stringify([botId, agentId]);

export function agentStatusLabel(status, tr) {
  return isAgentStatus(status) ? tr(...labels[status]) : status;
}

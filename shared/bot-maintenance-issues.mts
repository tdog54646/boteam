import type { Labels } from './renderer-models.mts'

// The desktop process and the renderer share a closed set of diagnostic messages.
// Never interpolate command output, prompts or connector responses into these labels.
export const maintenanceIssues = {
  github_auth:['请检查 GitHub CLI 的登录状态。','Check your GitHub CLI sign-in.'],
  github_access:['请检查仓库地址和当前 GitHub 账号的访问权限。','Check the repository and your GitHub account permissions.'],
  github_timeout:['读取 GitHub 活动超时，请稍后重试。','GitHub timed out. Try again later.'],
  github_cli_missing:['找不到 GitHub CLI，请检查安装。','GitHub CLI was not found. Check your installation.'],
  github_unavailable:['暂时无法读取仓库活动，请稍后重试。','Repository activity is unavailable. Try again later.'],
  source:['未能读取此来源，请检查连接后重试。','Could not read this source. Check the connection and try again.'],
  CLAUDE_AUTH:['请检查 Claude 登录状态或服务凭据。','Check your Claude sign-in or service credentials.'],
  CLAUDE_LIMIT:['Claude 触发限流或额度不足，请稍后重试。','Claude reached a rate or usage limit. Try again later.'],
  CLAUDE_MODEL:['所选 Claude 模型不可用，请检查模型设置。','The Claude model is unavailable. Check the model settings.'],
  CLAUDE_NETWORK:['暂时无法连接 Claude 服务，请稍后重试。','Could not reach Claude. Try again later.'],
  CLAUDE_CONTEXT:['输入超出 Claude 上下文限制，请检查模型设置。','Input exceeds the Claude context limit. Check the model settings.'],
  CLAUDE_OPTIONS:['请更新 Claude Code 后重试。','Update Claude Code and try again.'],
  CLAUDE_TIMEOUT:['Claude 响应超时，请稍后重试。','Claude timed out. Try again later.'],
  CLAUDE_UNAVAILABLE:['无法启动 Claude Code，请检查安装和执行权限。','Check the Claude Code installation and permissions.'],
  CLAUDE_RESPONSE:['Claude 返回的内容过长，请重试。','The Claude response was too long. Try again.'],
  CLAUDE_FAILED:['Claude 未能完成请求，请稍后重试。','Claude could not finish the request. Try again later.'],
  agent:['智能体暂不可用，请检查账号和启用状态。','Check the agent account and make sure it is enabled.'],
  timeout:['请求超时，请稍后重试。','The request timed out. Try again later.'],
  patrol_response:['智能体返回的巡视建议内容无效，请重试。','The agent returned invalid suggestions. Try again.'],
  tidy_response:['智能体返回的记忆整理操作无效，请重试。','The agent returned invalid memory operations. Try again.'],
  changed:['整理期间记忆已修改，请检查文件后重试。','Memory changed during upkeep. Review the files and try again.'],
  storage:['请检查记忆文件的大小和读写权限。','Check memory file size and permissions.'],
  legacy_failed:['旧版未记录具体失败原因，可以重新运行查看结果。','The previous version did not record the cause. Run again for details.'],
  legacy_source:['旧版未能读取部分来源，可以重新巡视查看结果。','The previous version could not read all sources. Run again for details.'],
  unknown:['本次运行未完成，请稍后重试。','The run did not finish. Try again later.'],
} satisfies Labels

export const memorySkipReasons = {
  invalid:['内容或格式无效','Invalid content or format'],
  missing:['找不到原始依据','Missing source'],
  duplicate:['已记录、待确认或已忽略','Already saved, pending or dismissed'],
  protected:['保留手写或受保护的内容','Protected or owner-written entry'],
  used:['已在本次整理中处理','Already processed in this run'],
  unrelated:['与原记忆无关','Unrelated to the original entry'],
  'not-newer':['没有更新的依据','No newer evidence'],
  limit:['达到本次整理上限','Run limit reached'],
  topic:['专题不符合归档要求','Ineligible topic'],
  unsafe:['涉及隐私或操作指令','Sensitive content or action request'],
  transient:['临时要求或疑问','Temporary request or question'],
  ungrounded:['私聊依据不足','Insufficient private chat evidence'],
} satisfies Labels

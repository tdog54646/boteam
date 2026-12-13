import type { AgentUpdate, CommandResult, Invoke, LocalAgent, Timer } from "./model.ts";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { errorText, Modal, Notice, Spinner } from "./ui";
import { useLanguage } from "./preferences";

import { bindPanel } from "./panels";
import type { TerminalCall } from "./WorkspaceTerminal";

const Terminal = lazy(() => import("./WorkspaceTerminal"));

export function AgentTerminal({ chatId, botId, invoke }: {chatId: string, botId?: string, invoke: Invoke}) {
  const call = useMemo<TerminalCall>(() => bindPanel(invoke, { chatId, botId }), [invoke, chatId, botId]);
  return <section className="wp-tab-body agent-cli-session">
    <Suspense fallback={<Spinner/>}><Terminal call={call} active startMethod="panelAgentStart" retained/></Suspense>
  </section>;
}

export function AgentInstallation({ agent, invoke, onClose, onExit }: {agent: LocalAgent, invoke: Invoke, onClose: () => void, onExit: () => void}) {
  const tr = useLanguage();
  const provider = agent.id;
  const call = useCallback<TerminalCall>(async (...[operation, payload]) => {
    if (operation === "panelTerminalStart") {
      return invoke("manageAgentInstallation", { ...payload, provider, action:"install" });
    }
    if (operation === "panelAgentStart" || operation === "panelTerminalStop") throw new Error("Unknown installation operation");
    return invoke("agentInstallationTerminal", operation === "panelTerminalInput"
      ? { provider, operation, id: payload.id, input: payload.input }
      : { provider, operation, ...payload });
  }, [invoke, provider]);
  return <Modal title={tr("安装", "Install") + " " + agent.label} subtitle={agent.install} onClose={onClose} wide>
    <div className="wp-tab-body agent-install-terminal"><Suspense fallback={<Spinner/>}>
      <Terminal call={call} active onExit={onExit}/>
    </Suspense></div>
  </Modal>;
}

export function AgentUpdateLog({ agent, job, invoke, onClose }: {agent: LocalAgent, job: AgentUpdate, invoke: Invoke, onClose: () => void}) {
  const tr = useLanguage();
  const [result, setResult] = useState<CommandResult<"agentUpdateLog">>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let timer: Timer;
    async function read() {
      try {
        const next = await invoke("agentUpdateLog", { provider: agent.id });
        if (!active) return;
        setError("");
        setResult(next);
        if (next?.status === "running") timer = setTimeout(read, 500);
      } catch (e) { if (active) setError(errorText(e)); }
    }
    read();
    return () => { active = false; clearTimeout(timer); };
  }, [agent.id, invoke, job.id, job.status]);
  const current = result?.id === job.id ? result : null;
  return <Modal title={tr(`${agent.label} 更新日志`, `${agent.label} update log`)} subtitle={agent.update} onClose={onClose} wide>
    <Notice>{error || current?.error}</Notice>
    <pre className="agent-update-log" tabIndex={0}>{current?.log || (job.status === "running"
      ? tr("正在等待更新命令的输出…", "Waiting for update output…") : tr("更新命令未输出日志。", "The command produced no output."))}</pre>
  </Modal>;
}

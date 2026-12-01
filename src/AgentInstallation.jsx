import React, { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { errorText, Modal, Notice, Spinner } from "./ui";
import { useLanguage } from "./preferences";
import { agentsById } from "../desktop/agent-catalog.mjs";

const Terminal = lazy(() => import("./WorkspaceTerminal"));

export function AgentTerminal({ chatId, botId, invoke }) {
  const call = useCallback((method, payload) => invoke(method, { ...payload, chatId, botId }), [invoke, chatId, botId]);
  return <section className="wp-tab-body agent-cli-session">
    <Suspense fallback={<Spinner/>}><Terminal call={call} active startMethod="panelAgentStart" retained/></Suspense>
  </section>;
}

export function AgentInstallation({ provider, invoke, onClose, onExit }) {
  const tr = useLanguage();
  const agent = agentsById[provider];
  const call = useCallback((operation, payload) =>
    operation === "panelTerminalStart"
      ? invoke("manageAgentInstallation", { ...payload, provider, action:"install" })
      : invoke("agentInstallationTerminal", { ...payload, provider, operation }),
  [invoke, provider]);
  return <Modal title={tr("安装", "Install") + " " + agent.label} subtitle={agent.install} onClose={onClose} wide>
    <div className="wp-tab-body agent-install-terminal"><Suspense fallback={<Spinner/>}>
      <Terminal call={call} active onExit={onExit}/>
    </Suspense></div>
  </Modal>;
}

export function AgentUpdateLog({ agent, job, invoke, onClose }) {
  const tr = useLanguage();
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    let timer;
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

import type { Translate } from "./model.ts";
import React, { useId } from "react";
import { ArrowRight, ArrowUp, Bot, Check, ChevronRight, Eye, Hand, Plus, X } from "lucide-react";
import { useLanguage } from "./preferences";
import claudeIcon from "../assets/providers/claude.svg";

function SurfacePreview({ chat, t }: {chat: boolean, t: Translate}) {
  const question = t("梳理一下登录是怎么工作的", "How does sign-in work?");
  const reply = t("浏览器提交到 /login，服务器检查密码并创建会话，然后将你重定向到应用。",
    "The browser posts to /login. The server checks the password, creates a session and redirects to the app.");
  return <span className="agent-preview" aria-hidden="true">
    <span className={'agent-preview-frame ' + (chat ? "is-chat" : "is-cli")}>
      <span className="agent-preview-tabs"><span><img src={claudeIcon} alt=""/>
        {chat ? t("解释登录流程", "Explain sign-in") : "Claude"} <X size={9}/></span><Plus size={10}/></span>
      {chat ? <span className="agent-preview-chat">
        <span className="agent-preview-question">{question}</span>
        <span className="agent-preview-read"><Eye size={11}/>{t("读取了", "Read")} <b>auth.ts</b></span>
        <span>{reply}</span>
        <span className="agent-preview-flow">{[t("浏览器", "Browser"), "/login", t("会话", "Session"), t("应用", "App")].map((step, i) =>
          <React.Fragment key={step}>{i > 0 && <ArrowRight size={14}/>}<b>{step}</b></React.Fragment>)}</span>
        <span className="agent-preview-composer">{t("随心输入，@ 引用文件，/ 使用命令", "Message, @ files, / commands")}
          <span><Plus size={9}/><Hand size={9}/>{t("请求批准", "Ask first")}<i>Opus</i><ArrowUp size={12}/></span>
        </span>
      </span> : <span className="agent-preview-terminal">
        <span className="agent-cli-brand"><Bot size={24}/><span><b>Claude Code</b><br/>Opus · ~/projects/acme-web</span></span>
        <span>› {question}</span>
        <b className="agent-preview-tool">Read(src/auth.ts)</b><span className="agent-preview-lines">└ Read 84 lines</span>
        <span>● {reply}</span>
        <span className="agent-preview-prompt">❯ ▌</span>
      </span>}
    </span>
  </span>;
}

export function AgentSurfaceChoices({ value, busy, onChange, reveal }: {value: string, busy: boolean, onChange: (mode: "chat" | "terminal") => void, reveal: () => void}) {
  const t = useLanguage();
  const name = useId();
  const title = t("智能体打开方式", "Open agents as");
  return <section>
    <header className="agents-section-heading"><h2>{title}</h2><p>{t("这台电脑上智能体的默认打开方式", "The default for agents on this computer.")}</p></header>
    <div className="agents-card agent-surfaces">
      <div role="radiogroup" aria-label={title} className="agent-surface-grid">
        {(["chat", "terminal"] as const).map(mode => {
          const chat = mode === "chat";
          const label = chat ? t("聊天", "Chat") : t("终端", "Terminal");
          return <label key={mode} className="agent-surface-tile">
            <input name={name} type="radio" value={mode} aria-label={label} checked={mode === value} disabled={busy}
              data-setting-terms={chat ? "智能体打开方式 聊天 chat" : "智能体打开方式 终端 terminal cli"}
              onChange={() => onChange(mode)}/>
            <SurfacePreview chat={chat} t={t}/>
            <span className="agent-surface-title"><span className="agent-radio-mark">{value === mode && <Check size={12} strokeWidth={3}/>}</span>{label}</span>
            <span className="agent-surface-caption">{chat ? t("富文本消息、可视化内容和图片", "Rich messages, visuals and images.")
              : t("每个智能体自己的 CLI", "Each agent’s own CLI.")}</span>
          </label>;
        })}
      </div>
      <button type="button" className="agent-choose-link" onClick={reveal}>{t("按智能体选择", "Choose per agent")}<ChevronRight size={14}/></button>
    </div>
  </section>;
}

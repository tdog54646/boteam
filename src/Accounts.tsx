import type { Account, Invoke } from "./model.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { cloudAccount } from "../shared/provider-accounts.mts";
import { CloudLogin } from "./provider-accounts/CloudLogin";
import { Copy, ExternalLink, KeyRound, RefreshCw } from "lucide-react";
import { useLanguage } from "./preferences";
import { Button, errorText, Field, identityLabel, Modal, needsAntigravityBinding, Notice, providerName, Spinner } from "./ui";

type LoginProps = ({account: Account; provider?: never} | {account?: never; provider: string}) & {
  candidateId?: string; invoke: Invoke; onClose: () => void; onDone: (id: string) => Promise<void>;
};

export function LoginDialog(props: LoginProps) {
  if (props.account && cloudAccount(props.account)) return <CloudLogin {...props}/>;
  return <NativeLoginDialog {...props}/>;
}

function NativeLoginDialog({ account, provider: requested, candidateId, invoke, onClose, onDone }: LoginProps) {
  const tr = useLanguage();
  const provider = account ? account.provider : requested;
  const [phase, setPhase] = useState("idle");
  const busy = phase !== "idle";
  const [error, setError] = useState("");
  const [missingCli, setMissingCli] = useState(
    () => !!account && needsAntigravityBinding(account) && !account.bin,
  );
  const showInstallGuide = provider === "antigravity" && !busy && missingCli;
  const retainedLogin =
    provider === "antigravity" && error.includes("已保留本次 Google 授权");
  const activeLogin = useRef<{id: string, restarting: boolean} | null>(null);
  const [linkReady,setLinkReady] = useState(false);
  const [linkNote,setLinkNote] = useState("");
  useEffect(()=>{
    const attempt=activeLogin.current;
    if (phase!=="waiting" || !attempt) return;
    let closed=false, delay=180;
    let timer: ReturnType<typeof setTimeout>;
    const check=async()=>{
      const ready=await invoke("loginLink",{requestId:attempt.id,action:"ready"}).catch(()=>false);
      if (closed || activeLogin.current!==attempt) return;
      if (ready) setLinkReady(true);
      else timer=setTimeout(check,delay=Math.min(delay*2,2000));
    };
    timer=setTimeout(check,delay);
    return ()=>{closed=true; clearTimeout(timer);};
  },[phase,invoke]);
  async function useLink(action:"copy"|"open") {
    const attempt=activeLogin.current;
    if (!attempt || attempt.restarting) return;
    const ok=await invoke("loginLink",{requestId:attempt.id,action}).catch(()=>false);
    if (activeLogin.current!==attempt) return;
    setLinkNote(!ok ? tr("无法使用此链接，请重新开始授权。","Link unavailable. Restart authorization.")
      : action==="copy" ? tr("已复制，仅供本人使用。1 分钟后自动清除。","Copied for your use only. Clears after one minute.")
      : tr("已请求在默认浏览器中打开。","Requested opening in your default browser."));
  }
  const cancelOnClose = useCallback(() => {
    const attempt = activeLogin.current;
    activeLogin.current = null;
    if (attempt) invoke("cancelLogin", { requestId: attempt.id }).catch(() => {});
  }, [invoke]);
  useEffect(() => cancelOnClose, [cancelOnClose]);
  function close() {
    cancelOnClose();
    onClose();
  }
  async function login({ fresh = false, restart = false } = {}) {
    const previous = activeLogin.current;
    if (previous && !restart) return;
    if (restart && (!previous || previous.restarting)) return;
    const attempt = { id: crypto.randomUUID(), restarting: !!previous };
    activeLogin.current = attempt;
    setLinkReady(false);
    setLinkNote("");
    setPhase(previous ? "restarting" : "waiting");
    setError("");
    setMissingCli(false);
    try {
      if (previous) {
        await invoke("cancelLogin", { requestId: previous.id });
        if (activeLogin.current !== attempt) return;
        attempt.restarting = false;
        setPhase("waiting");
      }
      const id = await invoke("login", { provider, accountId: account?.id, candidateId, requestId: attempt.id, fresh });
      if (activeLogin.current === attempt) await onDone(id);
    } catch (err) {
      if (activeLogin.current !== attempt) return;
      const message = errorText(err);
      setError(message);
      if (attempt.restarting) {
        // Keep ownership of the original request if cancellation itself failed.
        activeLogin.current = previous;
        setPhase("waiting");
        return;
      }
      setMissingCli(
        provider === "antigravity" && message.includes("未找到 Antigravity CLI（agy）"),
      );
    } finally {
      if (activeLogin.current === attempt) {
        activeLogin.current = null;
        setPhase("idle");
      }
    }
  }
  return (
    <Modal
      title={account ? tr("重新授权", "Reauthorize") : tr("添加账户", "Add account")}
      subtitle={
        retainedLogin
          ? tr("点击「继续设置」，按 Antigravity 终端提示完成剩余步骤。", "Choose Continue setup and follow the remaining steps in the Antigravity terminal.")
          : provider === "antigravity"
            ? tr("在浏览器中完成 Google 授权，结果会自动返回。首次使用时请按 Antigravity 提示完成设置。", "Authorize with Google in your browser. On first use, follow the Antigravity prompts to finish setup.")
            : tr("通过原生工具完成登录。", "Complete sign-in through the native CLI.")
      }
      onClose={close}
    >
      <form onSubmit={(event) => { event.preventDefault(); login(); }}>
        <Field label={tr("原生工具", "Native CLI")}>
          <span>{providerName(provider)}</span>
        </Field>
        {account && needsAntigravityBinding(account) ? (
          <p className="account-auth-hint">
            {account.email && (
              <>{tr("请在 Google 授权页选择", "On the Google sign-in page, choose")} <strong>{account.email}</strong>。</>
            )}
            {tr("授权成功后，已绑定的 Bot 将使用这个账号。", "Linked bots will use this account after authorization.")}
          </p>
        ) : account && (
          <div className="info-line">
            <KeyRound size={15} />
            {identityLabel(account)}
          </div>
        )}
        {busy && (
          <p className="busy-note" role="status">
            <Spinner />
            {phase === "restarting" ? tr("正在结束上一次授权…", "Ending the previous authorization…") : provider === "antigravity"
              ? tr("正在等待 Google 授权和 Antigravity 账号核验…", "Waiting for Google authorization and Antigravity account verification…")
              : tr("请完成原生登录，BoTeam 正在等待授权结果…", "Finish signing in. BoTeam is waiting for authorization…")}
          </p>
        )}
        {phase==="waiting" && linkReady && <div className="pa-login-links">
          <div>
            <button type="button" className="text-btn" onClick={()=>void useLink("open")}>
              <ExternalLink size={14}/>{tr("重新打开登录页","Reopen sign-in page")}
            </button>
            <button type="button" className="text-btn" onClick={()=>void useLink("copy")}>
              <Copy size={14}/>{tr("复制登录链接","Copy sign-in link")}
            </button>
          </div>
          <small role="status">{linkNote || tr("请在这台设备上完成登录，不要分享链接。","Sign in on this device. Do not share this link.")}</small>
        </div>}
        <Notice>{error}</Notice>
        {retainedLogin && (
          <button
            type="button"
            className="text-btn"
            onClick={() => login({ fresh: true })}
          >
            {tr("重新选择 Google 账号", "Choose another Google account")}
          </button>
        )}
        {showInstallGuide && (
          <button
            type="button"
            className="text-btn"
            onClick={async () => {
              try {
                await invoke("openAntigravityInstall");
              } catch (err) {
                setError(errorText(err));
              }
            }}
          >
            <ExternalLink size={14} />
            {tr("查看官方 CLI 安装说明", "View the official CLI installation guide")}
          </button>
        )}
        <div className="form-actions">
          <Button onClick={close}>{busy ? tr("取消授权", "Cancel authorization") : tr("取消", "Cancel")}</Button>
          {busy ? (
            <Button variant="primary" icon={RefreshCw} busy={phase === "restarting"}
              onClick={() => login({ restart: true })}>
              {tr("重新开始授权", "Restart authorization")}
            </Button>
          ) : (
            <Button type="submit" variant="primary" icon={KeyRound}>
              {retainedLogin ? tr("继续设置", "Continue setup") : tr("开始授权", "Start authorization")}
            </Button>
          )}
        </div>
      </form>
    </Modal>
  );
}

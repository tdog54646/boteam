import type { Timer } from "./model.ts";
import { usePreferences } from "./preferences";
import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { CirclePause, RefreshCw, Square } from "lucide-react";
import { errorText, IconButton, Notice } from "./ui";
import "@xterm/xterm/css/xterm.css";

import type { PanelOperations, TerminalOperation, TerminalOutput, TerminalSession, TerminalSize } from "../shared/panel-commands.mts";
type TerminalMethod = TerminalOperation | "panelTerminalStart" | "panelAgentStart";
type TerminalArgs = { [K in TerminalMethod]: [method: K, payload: PanelOperations[K]] }[TerminalMethod];
export type TerminalCall = (...args: TerminalArgs) => Promise<TerminalOutput | TerminalSession | void>;

export default function TerminalView({ call, active, startMethod = "panelTerminalStart", retained = false, onExit }: {call: TerminalCall, active: boolean, startMethod?: "panelTerminalStart" | "panelAgentStart", retained?: boolean, onExit?: (code?: number | null) => void}) {
  const { t: tr, appearance, fontScale } = usePreferences();
  const host = useRef<HTMLDivElement>(null);
  const exitCallback = useRef(onExit);
  exitCallback.current = onExit;
  const emulator = useRef<{term: Terminal, resize: () => void, theme: () => import("@xterm/xterm").ITheme}>(null);
  const [run, setRun] = useState(0);
  const [session, setSession] = useState<TerminalSession | null>(null);
  const [exit, setExit] = useState<{code?: number | null} | null>(null);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const [accountNotice, setAccountNotice] = useState("");

  useEffect(() => {
    if (!host.current) return;
    const element = host.current;
    setAccountNotice("");
    let current = true;
    let sessionId: string | undefined;
    let timer: Timer;
    let offset = 0;
    let ended = false;
    const style = getComputedStyle(element);
    function theme() {
      const background = style.getPropertyValue("--canvas").trim();
      const foreground = style.getPropertyValue("--fg").trim();
      return { background, foreground, cursor: foreground, cursorAccent: background };
    }
    const term = new Terminal({
      allowProposedApi: false,
      cursorBlink: true,
      fontFamily: style.getPropertyValue("--mono").trim(),
      fontSize: 12,
      scrollback: 4000,
      screenReaderMode: true,
      theme: theme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    function resize() {
      if (element.clientWidth && element.clientHeight) fit.fit();
    }
    resize();
    emulator.current = { term, resize, theme };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    setSession(null);
    setExit(null);
    setStopping(false);
    setError("");

    function send(write: (id: string) => Promise<unknown>) {
      if (!sessionId || ended) return;
      write(sessionId).catch((err: unknown) => {
        if (current) setError(errorText(err));
      });
    }
    function resizeSession(dimensions: TerminalSize) {
      send(id => call("panelTerminalResize", { id, ...dimensions }));
    }
    term.onResize(resizeSession);
    term.onData(input => send(id => call("panelTerminalInput", { id, input })));
    async function read() {
      try {
        if (!sessionId) return;
        const result = await call("panelTerminalRead", { id: sessionId, offset });
        if (!result || !("offset" in result)) throw new Error("Terminal output is unavailable");
        if (!current) return;
        offset = result.offset;
        if (result.output) term.write(result.output);
        if (result.accountNotice) setAccountNotice(result.accountNotice);
        if (result.exited) {
          ended = true;
          if (retained && result.restart) {
            setRun(value=>value+1);
            return;
          }
          setExit({ code: result.code });
          exitCallback.current?.(result.code);
        } else {
          timer = setTimeout(read, element.clientWidth ? (result.output ? 18 : 60) : 400);
        }
      } catch (err) {
        if (current) { ended = true; setError(errorText(err)); setExit({}); }
      }
    }
    const close = (id: string) => { if (!retained) call("panelTerminalClose", { id }).catch(() => {}); };
    call(startMethod, { cols: term.cols, rows: term.rows, restart:run > 0 }).then((started) => {
      if (!started || !("id" in started)) throw new Error("Terminal session is unavailable");
      if (!current) return close(started.id);
      sessionId = started.id;
      setSession(started);
      resizeSession({ cols: term.cols, rows: term.rows });
      read();
    }).catch((err: unknown) => { if (current) setError(errorText(err)); });

    return () => {
      current = false;
      clearTimeout(timer);
      if (sessionId) close(sessionId);
      observer.disconnect();
      emulator.current = null;
      term.dispose();
    };
  }, [call, run, startMethod, retained]);
  useEffect(() => {
    const current = emulator.current;
    if (!current) return;
    current.term.options.theme = current.theme();
    current.term.options.fontSize = Math.round(12 * fontScale);
    current.term.textarea?.setAttribute("aria-label", tr("终端输入", "Terminal input"));
    current.resize();
  }, [appearance, fontScale, tr, call, run]);
  useEffect(() => {
    if (!active || !session) return;
    emulator.current?.resize();
    emulator.current?.term.focus();
  }, [active, session]);

  return <>
    {accountNotice && <div className="pa-terminal-notice" role="status">{accountNotice}</div>}
    <div className="wp-tools">
      <span className="wp-tool-title" title={session?.cwd}>{session?.cwd || tr("终端", "Terminal")}</span>
      {exit || (!session && error) ?
        <IconButton icon={RefreshCw} label={tr("重新启动终端", "Restart terminal")} onClick={() => setRun(run + 1)} /> :
        <>
          <IconButton icon={retained ? CirclePause : Square} label={tr("中断当前命令", "Interrupt command")} disabled={!session || stopping}
            onClick={() => session && call("panelTerminalInterrupt", { id: session.id }).catch((err: unknown) => setError(errorText(err)))} />
          {retained && <IconButton icon={Square} label={tr("停止智能体终端", "Stop agent terminal")} disabled={!session || stopping}
            onClick={() => {
              if (!session) return;
              setStopping(true);
              call("panelTerminalStop", { id: session.id }).catch((err: unknown) => {
                setStopping(false);
                setError(errorText(err));
              });
            }} />}
        </>}
    </div>
    <Notice>{error}</Notice>
    <div className="wp-terminal" ref={host} onKeyDown={(event) => event.stopPropagation()} />
    {exit && <p className="wp-empty">{tr("终端已退出", "Terminal exited")}{exit.code != null && " · " + exit.code}</p>}
  </>;
}

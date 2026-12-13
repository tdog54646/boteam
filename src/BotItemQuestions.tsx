import type { AnswerChoice, ItemQuestion, QuestionHandle } from "./model.ts";
import React, {useImperativeHandle, useRef, useState} from "react";
import {Check} from "lucide-react";
import {useLanguage} from "./preferences";
import {questionReplyText} from "../shared/bot-item-questions.mts";

interface ItemQuestionsProps {
  ref?: React.Ref<QuestionHandle>;
  askId: string;
  questions: ItemQuestion[];
  answers: string[];
  live: boolean;
  ended: "replaced" | "skipped";
  busy: boolean;
  onChoose: AnswerChoice;
  onShowLive: () => void;
}

function heldAnswers(key: string,length: number) {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(key) || "null");
    if (Array.isArray(values) && values.length === length)
      return values.map((value: unknown) => typeof value === "string" ? value : "");
  } catch {}
  return Array<string>(length).fill("");
}

export function BotItemQuestions({ref,askId,questions,answers,live,ended,busy,onChoose,onShowLive}: ItemQuestionsProps) {
  const t = useLanguage();
  const key = "boteam.item-answers." + askId;
  const [held,setHeld] = useState(() => heldAnswers(key,questions.length));
  const [editing,setEditing] = useState<number | null>(null);
  const [checked,setChecked] = useState<Record<number, string[]>>({});
  const [other,setOther] = useState<Record<number, string>>({});
  const [typing,setTyping] = useState<number | null>(null);
  const [sending,setSending] = useState(false);
  const lock = useRef(false);
  function remember(next: string[]) {
    setHeld(next);
    try {
      if (next.some(Boolean)) localStorage.setItem(key,JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {}
  }
  async function send(next: string[],attachmentIds?: string[]) {
    if (busy || lock.current) return;
    const replies = next.flatMap((words,index) => words && !answers[index] ? [{index,words}] : []);
    if (!replies.length) return;
    lock.current = true;
    setSending(true);
    try {
      const ok = await onChoose(questionReplyText(questions,replies),false,{askId,replies},attachmentIds);
      if (ok) remember(Array<string>(questions.length).fill(""));
      return ok;
    } finally {lock.current = false; setSending(false);}
  }
  function pick(index: number,words: string,editFirst?: boolean) {
    if (!words || busy || lock.current) return;
    if (editFirst) { onChoose(words,true); return; }
    const next = Object.assign([...held],{[index]:words});
    remember(next);
    setEditing(null);
    setTyping(null);
    if (questions.every((_,i) => answers[i] || next[i])) void send(next);
  }
  function revise(index: number, question: ItemQuestion, draft: string) {
    const labels = question.options.map(option => option.label);
    if (question.multi) {
      const parts = draft.split(", ");
      setChecked({...checked,[index]:labels.filter(label => parts.includes(label))});
      setOther({...other,[index]:parts.filter(word => !labels.includes(word)).join(", ")});
    } else if (!labels.includes(draft)) {
      setTyping(index);
      setOther({...other,[index]:draft});
    }
    setEditing(index);
  }
  const active = live && editing !== null && !answers[editing] ? editing
    : questions.findIndex((_,index) => !answers[index] && !held[index]);
  useImperativeHandle(ref,() => ({
    // The main composer and the quick replies operate on the same currently visible question.
    async type(words: string,attachmentIds: string[]) {
      if (!live || active < 0 || !words) return false;
      const next = Object.assign([...held],{[active]:words});
      if (attachmentIds.length || questions.every((_,i) => answers[i] || next[i]))
        return Boolean(await send(next,attachmentIds));
      remember(next);
      setTyping(null); setEditing(null);
      return true;
    }
  }));
  const disabled = Boolean(busy || sending);
  const pending = held.some((word,index) => word && !answers[index]);
  return <div className="item-question-lines">
    {questions.map((question,index) => {
      const answer = answers[index], draft = held[index], show = live && !answer && index === active;
      const selected = checked[index] || [];
      const own = (other[index] || "").trim();
      // Keep the option order in the answer regardless of the order the boxes were checked.
      const words = [...question.options.filter(option => selected.includes(option.label)).map(option => option.label), own].filter(Boolean).join(", ");
      if (!show && !answer && !draft && live && questions.length > 1) return null;
      return <div key={question.prompt} className={"item-question-line" + (show ? " current" : "")}>
        <div className="item-question-heading"><span>{question.prompt}</span>
          {(answer || draft) && !show && <><span> → {answer || draft}</span>
            {!answer && draft && (live ? <button type="button" disabled={disabled} onClick={() => revise(index, question, draft)}>{t("更改","Change")}</button>
              : <button type="button" onClick={() => onChoose(questionReplyText(questions,[{index,words:draft}]),true,undefined,undefined,true)}>{t("尚未发送","Not sent yet")}</button>)}</>}
        </div>
        {show && <div className="item-answers">
          {question.options.map((option,optionIndex) => <button type="button" key={option.label} disabled={disabled}
            aria-pressed={question.multi ? selected.includes(option.label) : undefined}
            onClick={event => {
              if (!question.multi) return pick(index,option.label,event.altKey || event.shiftKey);
              setChecked({...checked,[index]:selected.includes(option.label) ? selected.filter(label => label !== option.label) : [...selected,option.label]});
            }}>
            {question.multi && <span className="item-answer-check">{selected.includes(option.label) && <Check size={12}/>}</span>}
            <span>{option.label}{option.detail && <small>{option.detail}</small>}</span>
            {question.recommended === optionIndex && <small className="item-answer-recommended">{t("推荐","Recommended")}</small>}
          </button>)}
          {(typing === index || !question.options.length) ? <input autoFocus={typing === index} maxLength={7800} value={other[index] || ""}
            aria-label={t("自填答案","Write an answer")} placeholder={t("输入你的答案…","Type your answer…")} disabled={disabled}
            onChange={event => setOther({...other,[index]:event.target.value})} onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); pick(index,question.multi ? words : own); }
            }}/> : <button type="button" disabled={disabled} onClick={() => setTyping(index)}>{t("其他…","Other…")}</button>}
          {(question.multi || typing === index || !question.options.length) &&
            <button type="button" className="item-answer-submit" disabled={disabled || !(question.multi ? words : own)}
              onClick={() => pick(index,question.multi ? words : own)}>{questions.some((_,i) => i !== index && !answers[i] && !held[i])
                ? t("下一题","Next") : t("发送答复","Send answer")}</button>}
        </div>}
      </div>;
    })}
    {live && pending && !sending && <button type="button" className="item-text-action" disabled={disabled} onClick={() => send(held)}>
      {t("发送已选答复","Send selected answers")}</button>}
    {!live && ended && questions.some((_,index) => !answers[index]) &&
      (ended === "replaced" ? <button type="button" className="item-text-action" onClick={onShowLive}>{t("已被新的问题替代","Replaced by a newer question")}</button>
      : <small>{t("已跳过","Skipped")}</small>)}
  </div>;
}

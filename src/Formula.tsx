import React from "react";
import katex from "katex";
import "katex/dist/katex.min.css";

export default React.memo(function Formula({ text, display }: {text: string, display?: boolean}) {
  let html: string;
  try {
    html = katex.renderToString(text, { displayMode: display, throwOnError: false, strict: false, trust: false });
  } catch {
    return <code className="katex-error">{text}</code>;
  }
  const Tag = display ? "div" : "span";
  return <Tag className={display ? "md-math-block" : undefined} dangerouslySetInnerHTML={{ __html: html }} />;
});

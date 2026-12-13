import "./bot-working-indicator.css";

export function BotWorkingIndicator({ label, className = "" }: {label?: string, className?: string}) {
  return <i className={`bot-working-indicator ${className}`.trim()}
    role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}/>;
}

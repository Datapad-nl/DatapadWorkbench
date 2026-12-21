type Props = {
  status: string | null
  modeHint: string
  tokensPerSecond?: number
}

export function ComposerFooter({ status, modeHint, tokensPerSecond }: Props): React.JSX.Element {
  const hint = status ?? `↵ send · ⇧↵ new line · Esc Esc rewind · ${modeHint}`
  return (
    <div className="mt-2 flex items-center justify-center gap-2 text-[11px] tabular-nums text-faint">
      <span className="truncate" title={hint}>{hint}</span>
      {tokensPerSecond != null && (
        <span
          className="shrink-0 border-l border-line-strong pl-2 text-muted"
          title="Last reply · estimated output tokens per second, excluding time to first token"
        >
          {tokensPerSecond < 0.1 ? '<0.1' : tokensPerSecond.toFixed(1)} tok/s
        </span>
      )}
    </div>
  )
}

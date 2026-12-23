import { hasCodexSubscription, type ClaudeCliInfo, type VoiceSettings } from '../../../shared/types'

type Engine = VoiceSettings['conversationEngine']

export function ConversationEngine({ account, engine, onChange }: {
  account: ClaudeCliInfo
  engine: Engine
  onChange: (engine: Engine) => void
}): React.JSX.Element {
  const available = hasCodexSubscription(account)
  return (
    <div className="space-y-2 text-[12px] text-ink">
      <select
        aria-label="Conversation engine"
        className="w-full rounded-lg border border-line bg-canvas px-3 py-2 outline-none focus:border-accent/60"
        value={engine}
        onChange={(event) => onChange(event.target.value === 'codex' ? 'codex' : 'local')}
      >
        <option value="local">Local · Whisper and Supertonic</option>
        <option value="codex" disabled={!available}>Codex Voice · Experimental</option>
      </select>
      <p className="text-muted">
        {!available
          ? 'Sign in to Codex with a ChatGPT subscription to enable Codex Voice.'
          : engine === 'codex'
            ? 'Talk directly with OpenAI using your ChatGPT plan. Only requested actions and relevant context go to your chat agent. OpenAI receives live audio and action results.'
            : 'Codex subscription detected. You can use Codex Voice without an API key.'}
      </p>
    </div>
  )
}

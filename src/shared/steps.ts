/**
 * Marks where an agent's reply paused for tool calls. The chat shows the text
 * before each break as a step and the text after the last break as the answer.
 */
export const STEP_BREAK = '\n\n<!--step-->\n\n'

const STEP_SPLIT = '<!--step-->'

/** A reply cut at its step breaks; the last part is the answer. */
export function replySteps(text: string): string[] {
  return text
    .split(STEP_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean)
}

/** The block a `show_visual` call leaves in a reply. Global, so only for `match` and `replace`, which keep no position. */
export const VISUAL_BLOCK = /```visual\n([\s\S]*?)\n```/g

function visualLabel(json: string): string {
  try {
    const { title } = JSON.parse(json) as { title?: unknown }
    return typeof title === 'string' && title ? `[Visual: ${title}]` : '[Visual]'
  } catch {
    return '[Visual]'
  }
}

/** The reply as plain markdown, for copying, speaking, searching and prompts. A visual is named by its title. */
export function plainReply(text: string): string {
  const joined = text.includes(STEP_SPLIT) ? replySteps(text).join('\n\n') : text
  return joined.replace(VISUAL_BLOCK, (_block, json: string) => visualLabel(json))
}

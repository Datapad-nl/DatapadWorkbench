import { describe, expect, it } from 'vitest'
import { STEP_BREAK, plainReply, replySteps } from './steps'

describe('replySteps', () => {
  it('keeps a reply without breaks whole', () => {
    expect(replySteps('One paragraph.\n\nAnother.')).toEqual(['One paragraph.\n\nAnother.'])
  })

  it('cuts at each break and drops empty parts', () => {
    const text = `Reading the file.${STEP_BREAK}${STEP_BREAK}Now the edits:${STEP_BREAK}Done.\n\nAll tests pass.`
    expect(replySteps(text)).toEqual(['Reading the file.', 'Now the edits:', 'Done.\n\nAll tests pass.'])
  })
})

describe('plainReply', () => {
  it('turns breaks into paragraph breaks', () => {
    expect(plainReply(`First.${STEP_BREAK}Second.`)).toBe('First.\n\nSecond.')
  })

  it('leaves other text untouched', () => {
    expect(plainReply('  as is  ')).toBe('  as is  ')
    expect(plainReply('```ts\nconst a = 1\n```\n')).toBe('```ts\nconst a = 1\n```\n')
  })

  const visual = (json: string): string => `\n\n\`\`\`visual\n${json}\n\`\`\`\n\n`

  it('names each visual by its title', () => {
    const text = `Before.${visual('{"id":"a","title":"Sales $& costs"}')}Between.${visual('{"id":"b"}')}After.`
    expect(plainReply(text)).toBe('Before.\n\n[Visual: Sales $& costs]\n\nBetween.\n\n[Visual]\n\nAfter.')
  })

  it('takes a malformed visual block for an untitled one', () => {
    for (const json of ['{"id":', 'null', '{"title":3}']) expect(plainReply(visual(json)).trim()).toBe('[Visual]')
  })

  it('names visuals in a reply with step breaks', () => {
    const text = `Drawing.${visual('{"id":"a","title":"Plan"}')}${STEP_BREAK}Done.`
    expect(plainReply(text)).toBe('Drawing.\n\n[Visual: Plan]\n\nDone.')
  })
})

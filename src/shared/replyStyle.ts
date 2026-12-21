/**
 * What a chat is told when Settings asks for short replies. It shapes the reply at the end of a turn;
 * the progress sentences during a turn stay.
 */
export const SHORT_REPLIES_RULE = [
  'Keep progress updates. Start short final replies with the result or action. Include only decision or action essentials. Skip greetings, recaps, process, irrelevant numbers and sign-offs.',
  'Number steps, one action each. Limit lists to five priorities and mention any remainder. For multi-turn work give progress and next step in one line.',
  'For errors give location, cause and fix. Offer unrelated findings separately in one final line. End open issues with one question or action.',
  'Give full explanations with headings when requested. Confirm before destructive actions. If unclear ask one short question.'
].join(' ')

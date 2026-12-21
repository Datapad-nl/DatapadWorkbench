/**
 * The notetaker's picture, shown as its camera in a meeting: channels between src/main/meetingJoin.ts and the
 * meeting view's preload, src/preload/meetingPicture.ts. Neither reaches the meeting page itself.
 */

/** The preload asks for the picture once, as a data URL. */
export const MEETING_PICTURE_GET = 'meeting-picture:get'
/** Main replaces the picture while the call runs, with a data URL. */
export const MEETING_PICTURE_SET = 'meeting-picture:set'

import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getPath: () => '/nowhere' } }))

import { fitWithin } from './notetakerPicture'

describe('fitWithin', () => {
  it('scales a large image down to fit the 1280×720 frame, keeping its shape', () => {
    expect(fitWithin(3840, 2160)).toEqual({ width: 1280, height: 720 })
    // Portrait: the height limits it.
    expect(fitWithin(1000, 2000)).toEqual({ width: 360, height: 720 })
    // Wide: the width limits it.
    expect(fitWithin(4000, 1000)).toEqual({ width: 1280, height: 320 })
  })

  it('never enlarges a small image', () => {
    expect(fitWithin(400, 300)).toEqual({ width: 400, height: 300 })
    expect(fitWithin(1280, 720)).toEqual({ width: 1280, height: 720 })
  })

  it('keeps at least one pixel', () => {
    expect(fitWithin(100_000, 1)).toEqual({ width: 1280, height: 1 })
  })
})

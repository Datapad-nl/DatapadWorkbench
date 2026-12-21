import { nativeImage } from 'electron'
import { mkdir, rm, stat, writeFile } from 'fs/promises'
import { notetakerDir } from './notetakerStore'

/**
 * The notetaker's picture, shown as its camera in meetings: one PNG in the notetaker's folder, at most the size of
 * the camera's 1280×720 frame. The meeting view draws it whole on a dark 16:9 background.
 */

const FRAME = { width: 1280, height: 720 }
const PREVIEW_WIDTH = 320
const MAX_BYTES = 20 * 1024 * 1024

export function picturePath(): string {
  return notetakerDir('picture.png')
}

/** The size that fits within `box` with the same aspect ratio; never larger than it was. */
export function fitWithin(
  width: number,
  height: number,
  box: { width: number; height: number } = FRAME
): { width: number; height: number } {
  const scale = Math.min(1, box.width / width, box.height / height)
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** Saves the image at `source`, a path the main process chose, as the picture: scaled down to fit the frame. */
export async function savePicture(source: string): Promise<void> {
  if ((await stat(source)).size > MAX_BYTES) throw new Error('Choose an image under 20 MB.')
  const image = nativeImage.createFromPath(source)
  if (image.isEmpty()) throw new Error('That image could not be read. Choose a PNG, JPEG or WebP image.')
  const size = image.getSize()
  const fit = fitWithin(size.width, size.height)
  const scaled = fit.width < size.width ? image.resize({ ...fit, quality: 'best' }) : image
  await mkdir(notetakerDir(), { recursive: true })
  await writeFile(picturePath(), scaled.toPNG())
}

export async function removePicture(): Promise<void> {
  await rm(picturePath(), { force: true })
}

let preview: { at: number; url: string } | null = null

/** A small preview of the picture saved at `at`, as a data URL; null when it cannot be read. */
export function picturePreview(at: number): string | null {
  if (preview?.at === at) return preview.url
  const image = nativeImage.createFromPath(picturePath())
  if (image.isEmpty()) return null
  const url = image.resize({ width: PREVIEW_WIDTH, quality: 'good' }).toDataURL()
  preview = { at, url }
  return url
}

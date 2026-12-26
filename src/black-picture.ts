/** Whether Firefox reported that it could not open a sound output. An empty or unrelated error is inconclusive. */
export const isUnheard = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'message' in error
  && typeof error.message === 'string' && error.message.includes('OnMediaSinkAudioError')

// One VP8 track, 16 by 16 pixels, with millisecond timestamps.
const header = [
  0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d,
  0x18, 0x53, 0x80, 0x67, 0xff,
  0x15, 0x49, 0xa9, 0x66, 0x87, 0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40,
  0x16, 0x54, 0xae, 0x6b, 0x9b, 0xae, 0x99, 0xd7, 0x81, 0x01, 0x73, 0xc5, 0x81, 0x01, 0x83, 0x81, 0x01,
  0x86, 0x85, 0x56, 0x5f, 0x56, 0x50, 0x38, 0xe0, 0x86, 0xb0, 0x81, 0x10, 0xba, 0x81, 0x10,
]

// A WebM cluster with one black keyframe. The four bytes after E7 84 and 9B 84 hold its start and duration.
const cluster = [
  0x1f, 0x43, 0xb6, 0x75, 0xb3, 0xe7, 0x84, 0, 0, 0, 0,
  0xa0, 0xab, 0xa1, 0xa3, 0x81, 0, 0, 0,
  0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a, 0x10, 0x00, 0x10, 0x00, 0x00, 0x47, 0x08, 0x85, 0x85, 0x88,
  0x99, 0x84, 0x88, 0x02, 0x02, 0x00, 0x0c, 0x0d, 0x60, 0x00, 0xfe, 0xff, 0xab, 0x50, 0x80,
  0x9b, 0x84, 0, 0, 0, 0,
]

// An error or abort is followed by updateend. Wait for it so the next append cannot take it for its own.
const append = (buffer: SourceBuffer, bytes: Uint8Array<ArrayBuffer>) => new Promise<void>((resolve, reject) => {
  buffer.appendBuffer(bytes)
  let failure: Event | undefined
  const failed = (event: Event) => { failure = event }
  buffer.addEventListener('error', failed)
  buffer.addEventListener('abort', failed)
  buffer.addEventListener('updateend', () => {
    buffer.removeEventListener('error', failed)
    buffer.removeEventListener('abort', failed)
    if (failure) reject(new Error('Could not append the black picture', { cause: failure }))
    else resolve()
  }, { once: true })
})

// One long frame can leave a hole after a seek. Firefox stalls at gaps over half a second.
const fill = async (buffer: SourceBuffer, at: number, end: number) => {
  while (at < end) {
    const count = Math.min(1_024, Math.ceil((end - at) / 250))
    const data = new Uint8Array(count * cluster.length)
    const view = new DataView(data.buffer)
    for (let offset = 0; offset < data.length; offset += cluster.length) {
      const duration = Math.min(250, end - at)
      data.set(cluster, offset)
      view.setUint32(offset + 7, at)
      view.setUint32(offset + cluster.length - 4, duration)
      at += duration
    }
    await append(buffer, data)
  }
}

/**
 * Adds a black VP8 track to an open MediaSource with only audio. Call `start()` once while appending the
 * audio header, then `cover(from, to)` for each audio segment in seconds. Wait for both tracks before
 * ending the stream. The caller decides whether to retry on a new source after `isUnheard(error)`.
 *
 * Firefox 153 with no sound output, 2026-12-27: audio alone stops with OnMediaSinkAudioError. With a
 * picture too, playback advances in silence. This supplies a clock for a player drawing its own pictures.
 * Chromium 151 and WebKit 26.5 played the two seconds of Opus audio with either layout. The extra track
 * requires WebM/VP8 support and uses unsigned 32-bit millisecond timestamps.
 */
export const addBlackPicture = (source: MediaSource) => {
  const buffer = source.addSourceBuffer('video/webm; codecs="vp8"')
  let pending = Promise.resolve()
  const enqueue = (run: () => Promise<void>) => {
    pending = pending.then(run, run)
    return pending
  }
  return {
    start: () => enqueue(() => append(buffer, new Uint8Array(header))),
    cover: (from: number, to: number) => enqueue(async () => {
      let at = Math.max(0, Math.floor(from * 1_000))
      const end = Math.floor(to * 1_000)
      if (!Number.isFinite(from) || !Number.isFinite(to) || end > 0xffff_ffff) throw new RangeError('Invalid black picture time range')
      // Firefox can miss the end if the last frame is appended twice. Read ranges only after earlier appends.
      const ranges = buffer.buffered
      for (let i = 0; i < ranges.length && at < end; i++) {
        const next = Math.round(ranges.end(i) * 1_000)
        if (next <= at) continue
        await fill(buffer, at, Math.min(end, Math.round(ranges.start(i) * 1_000)))
        at = next
      }
      await fill(buffer, at, end)
    }),
  }
}

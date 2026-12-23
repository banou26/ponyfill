type Watch = {
  waiting: Map<number, VideoFrameRequestCallback>
  /** How many pictures were reported since the last seek, the third of them, and the newest. */
  reports: number
  third?: VideoFrameCallbackMetadata
  last?: VideoFrameCallbackMetadata
  /** By how much `presentedFrames` of the picture on screen was past what `shown` said, at each of the last three. */
  ahead: number[]
}

const watches = new WeakMap<HTMLVideoElement, Watch>()

const shown = (video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames

// only Firefox has it, and only there `shown` counts what its name says
const counts = (video: HTMLVideoElement) => 'mozPresentedFrames' in video

/** The picture on screen: its time, and how many it is past the last one reported. */
const onScreen = (video: HTMLVideoElement, last: VideoFrameCallbackMetadata, ahead: number[], length: number) => {
  if (counts(video)) {
    // a busy Firefox counts a picture late, which makes the distance too large, never too small
    const missed = shown(video) + Math.min(...ahead) - last.presentedFrames
    return { mediaTime: last.mediaTime + missed * length, missed }
  }
  const picture = new VideoFrame(video)
  const mediaTime = picture.timestamp / 1e6
  picture.close()
  return { mediaTime, missed: mediaTime > last.mediaTime ? Math.max(1, Math.round((mediaTime - last.mediaTime) / length)) : 0 }
}

const reportPause = (video: HTMLVideoElement, watch: Watch) => {
  const { waiting, reports, third, last, ahead } = watch
  if (!waiting.size || reports < 4 || !third || !last) return
  // the third, since Firefox gives the first picture after a seek the time the seek went to, and can report one 4
  // further on before it goes back to the next
  const length = (last.mediaTime - third.mediaTime) / (last.presentedFrames - third.presentedFrames)
  let picture
  // a video from another origin may not be read
  try { picture = onScreen(video, last, ahead, length) } catch { return }
  if (!picture.missed) return
  const now = performance.now()
  const metadata = {
    ...last, presentationTime: now, expectedDisplayTime: now,
    mediaTime: picture.mediaTime, presentedFrames: last.presentedFrames + picture.missed,
  }
  watch.last = metadata
  // a copy, since a callback asks for the next one
  for (const [handle, callback] of Array.from(waiting)) {
    cancelVideoFrameCallback(video, handle)
    callback(now, metadata)
  }
}

const watchOf = (video: HTMLVideoElement) => {
  const known = watches.get(video)
  if (known) return known
  const watch: Watch = { waiting: new Map(), reports: 0, ahead: [] }
  watches.set(video, watch)
  if (navigator.vendor !== 'Apple Computer, Inc.') {
    video.addEventListener('pause', () => {
      reportPause(video, watch)
      // it can count the last picture up to 30 ms after the pause
      if (counts(video)) setTimeout(() => { if (video.paused) reportPause(video, watch) }, 100)
    })
  }
  for (const event of ['seeking', 'emptied']) video.addEventListener(event, () => { watch.reports = 0 })
  return watch
}

/**
 * `HTMLVideoElement.requestVideoFrameCallback()`, taking the video first, which also reports the
 * picture a pause leaves on screen. From `@banou/ponyfill/video-rvfc` only, as a method of an element
 * the caller holds (see the root entry). Its handle is cancelled with `cancelVideoFrameCallback(video,
 * handle)` from the same entry.
 *
 * The specification calls a waiting callback whenever a picture was shown since the last call, also
 * once the video is paused. A step to the next picture depends on it: counted from one picture too
 * early, it goes to the picture already on screen, or back.
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-23, macOS, headless and muted, Playwright's Firefox 153, Chromium 151 and WebKit 26.5: a film
 * whose pictures show their own number, 24 a second, played for 0.6 to 0.9 s and paused. How many
 * pictures the last callback was behind the one on screen:
 *
 * | | Firefox | Chromium | WebKit |
 * | --- | --- | --- | --- |
 * | paused | 1 in 6 of 8 pauses | never | never |
 * | paused after the page was busy for 120 ms | 3 or 4, in all 8 | never | never |
 * | paused at half speed | 1 in 5 of 6 | never | never |
 * | paused at double speed | 1 in 1 of 6 | never | never |
 * | the callback asked for at the pause, 0.3 s after the last | 7 or 8, in all 6 | 6 or 7, in all 6 | 6 or 7, in all 6 |
 *
 * The last row happens to a page that asks in time, too, when the browser is so busy that the request
 * arrives after the pictures: 3 behind in Chromium on a CI runner (2026-12-22).
 *
 * Nothing makes Firefox report the picture later: not another request, a change of the style, size,
 * speed or place of the element, a bitmap made of it, or a captured stream.
 *
 * ## The pick
 *
 * As specified: on `pause`, when the picture on screen is not the last one reported, the waiting
 * callbacks get it at once. Behind in none of the pauses above, but for the last row in WebKit, which
 * is left as it is: nothing there says which picture is on screen.
 *
 * Firefox counts the pictures it has shown (the count is of those decoded elsewhere) and says with each
 * report whether that picture is on screen or about to be. Together they name the picture on screen, by
 * the time of `pause`, at 60 pictures a second too (84 of 84 pauses, 2026-12-23). On a computer that does
 * not keep up both can come late, so the last three reports are compared, and a second look 100 ms after
 * the pause can bring one more callback. Right in 511 of 512 pauses then, on Linux and macOS, half of them
 * with every core busy, where Firefox itself was right in 132 of 360 (2026-12-23). The picture's time is
 * worked out from the reports since the last seek, so it takes four of them, and pictures at even distances.
 * In Chromium the picture says its own time through a `VideoFrame`, which it does not for a video from
 * another origin without CORS.
 */
export const requestVideoFrameCallback = (video: HTMLVideoElement, callback: VideoFrameRequestCallback): number => {
  const watch = watchOf(video)
  const handle = video.requestVideoFrameCallback((now, metadata) => {
    watch.waiting.delete(handle)
    const { presentedFrames, expectedDisplayTime, presentationTime } = metadata
    if (presentedFrames !== watch.last?.presentedFrames) {
      if (++watch.reports === 3) watch.third = metadata
      const aboutToBe = expectedDisplayTime > presentationTime ? 1 : 0
      watch.ahead = [...watch.ahead.slice(-2), presentedFrames - aboutToBe - shown(video)]
    }
    watch.last = metadata
    callback(now, metadata)
  })
  watch.waiting.set(handle, callback)
  return handle
}

/** `HTMLVideoElement.cancelVideoFrameCallback()` for the handles of `requestVideoFrameCallback` from this entry. */
export const cancelVideoFrameCallback = (video: HTMLVideoElement, handle: number): void => {
  watches.get(video)?.waiting.delete(handle)
  video.cancelVideoFrameCallback(handle)
}

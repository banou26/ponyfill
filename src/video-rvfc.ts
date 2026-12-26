type Report = Pick<VideoFrameCallbackMetadata, 'mediaTime' | 'presentedFrames'> & {
  /** By how much `presentedFrames` of the picture on screen was past what `shown` said. */
  ahead: number
}

type Watch = {
  waiting: Map<number, VideoFrameRequestCallback>
  /** The last ten since the last seek. */
  reports: Report[]
  last?: VideoFrameCallbackMetadata
}

const watches = new WeakMap<HTMLVideoElement, Watch>()

const shown = (video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames

// only Firefox has it, and only there `shown` counts what its name says
const counts = (video: HTMLVideoElement) => 'mozPresentedFrames' in video

/** How long a picture is on: the usual distance from one report to the next, since a busy Firefox reports one from further on now and then. */
const lengthOf = (reports: Report[]) => {
  const lengths = reports.slice(1)
    .map(({ mediaTime, presentedFrames }, i) => (mediaTime - reports[i]!.mediaTime) / (presentedFrames - reports[i]!.presentedFrames))
    .filter((length) => length > 0).sort((a, b) => a - b)
  return lengths[lengths.length >> 1]
}

/** The most frequent one. */
const usual = (values: number[]) => {
  const often = (value: number) => values.filter((one) => one === value).length
  return values.reduce((best, value) => often(value) < often(best) ? best : value)
}

/** The picture on screen: its time, and how many it is past the last one reported. */
const onScreen = (video: HTMLVideoElement, last: VideoFrameCallbackMetadata, reports: Report[], length: number) => {
  if (counts(video)) {
    // Where Firefox knows of no next refresh, it reports the last picture that waits, up to ten further on, and when it goes back
    // its number goes up by one. And one that it skips, since it cannot decode in time, is counted and has no number. Only the
    // reports since then agree
    const since = reports.findLastIndex(({ mediaTime, ahead }, i) =>
      !i || mediaTime < reports[i - 1]!.mediaTime || ahead < reports[i - 1]!.ahead - 2)
    // a busy Firefox counts a picture late, and a busy page hears of one late, so what most of them say is right
    const missed = shown(video) + usual(reports.slice(since).map(({ ahead }) => ahead)) - last.presentedFrames
    return { mediaTime: last.mediaTime + missed * length, missed }
  }
  const picture = new VideoFrame(video)
  const mediaTime = picture.timestamp / 1e6
  picture.close()
  return { mediaTime, missed: mediaTime > last.mediaTime ? Math.max(1, Math.round((mediaTime - last.mediaTime) / length)) : 0 }
}

const reportPause = (video: HTMLVideoElement, watch: Watch) => {
  const { waiting, reports, last } = watch
  const length = lengthOf(reports)
  if (!waiting.size || reports.length < 4 || !length || !last) return
  let picture
  // a video from another origin may not be read
  try { picture = onScreen(video, last, reports, length) } catch { return }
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
  const watch: Watch = { waiting: new Map(), reports: [] }
  watches.set(video, watch)
  if (navigator.vendor !== 'Apple Computer, Inc.') {
    video.addEventListener('pause', () => {
      reportPause(video, watch)
      // it can count the last picture up to 30 ms after the pause
      if (counts(video)) setTimeout(() => { if (video.paused) reportPause(video, watch) }, 100)
    })
  }
  for (const event of ['seeking', 'emptied']) video.addEventListener(event, () => { watch.reports = [] })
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
 * report when that picture is on screen. Together they name the picture on screen, by the time of `pause`,
 * at 60 pictures a second too (84 of 84 pauses, 2026-12-23). On a busy computer the count comes late, or the
 * report does, so what most of the last ten reports say is taken, and a second look 100 ms after the pause
 * can bring one more callback. The time of a picture that was not reported is worked out from the usual
 * distance since the last seek. So it takes four reports, and over a gap in the film it is off.
 *
 * 2026-12-26, Linux, on one core, two and all of a busy computer, how many pauses were named right. Where
 * something moves in the page, as here, Firefox tells of most pictures up to 16 ms before they are on. The
 * films with gaps lack every fifth picture, or one in sixteen:
 *
 * | | Firefox itself | with this | with gaps: Firefox itself | with this |
 * | --- | --- | --- | --- | --- |
 * | nothing else to do | 49 of 72 | 72 | 100 of 144 | 138 |
 * | the page busy for 120 ms before | 1 of 72 | 72 | 4 of 144 | 75 |
 * | 45 ms of work after every fifth picture | 37 of 72 | 72 | 77 of 144 | 130 |
 * | another callback that works 10 or 20 ms for each picture first | 90 of 144 | 139 | 175 of 288 | 268 |
 * | the same with 30 ms | 26 of 72 | 52 | 81 of 144 | 106 |
 *
 * Where the computer cannot decode a film in time, Firefox skips pictures and counts them. Both are mostly wrong then.
 *
 * In Chromium the picture says its own time through a `VideoFrame`, which it does not for a video from
 * another origin without CORS.
 */
export const requestVideoFrameCallback = (video: HTMLVideoElement, callback: VideoFrameRequestCallback): number => {
  const watch = watchOf(video)
  const handle = video.requestVideoFrameCallback((now, metadata) => {
    watch.waiting.delete(handle)
    const { mediaTime, presentedFrames, expectedDisplayTime } = metadata
    if (presentedFrames !== watch.last?.presentedFrames) {
      // by the clock, since another callback can have worked for 20 ms before this one. It is counted some ms before its time
      const aboutToBe = expectedDisplayTime > performance.now() + 4 ? 1 : 0
      watch.reports = [...watch.reports.slice(-9), { mediaTime, presentedFrames, ahead: presentedFrames - aboutToBe - shown(video) }]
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

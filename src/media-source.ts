type NativeMediaSource = globalThis.MediaSource
type NativeMediaSourceConstructor = typeof globalThis.MediaSource
type ManagedMediaSourceConstructor = NativeMediaSourceConstructor & {
  readonly prototype: NativeMediaSource & { readonly streaming: boolean }
}
type MediaSourceGlobal = typeof globalThis & {
  MediaSource?: NativeMediaSourceConstructor
  ManagedMediaSource?: ManagedMediaSourceConstructor
}

const native = (): NativeMediaSourceConstructor | undefined => {
  const scope = globalThis as MediaSourceGlobal
  return scope.MediaSource ?? scope.ManagedMediaSource
}

class MediaSourcePonyfill {
  // set, and not left to a declaration: a consumer's minifier renames the class, and `name` went with it
  static { Object.defineProperty(this, 'name', { value: 'MediaSource' }) }

  static isTypeSupported(type: string): boolean {
    const Ctor = native()
    return typeof Ctor?.isTypeSupported === 'function' ? Ctor.isTypeSupported(type) : false
  }

  static get canConstructInDedicatedWorker(): boolean {
    const Ctor = native() as (NativeMediaSourceConstructor & { canConstructInDedicatedWorker?: boolean }) | undefined
    return Boolean(Ctor?.canConstructInDedicatedWorker)
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    const scope = globalThis as MediaSourceGlobal
    return (
      (typeof scope.MediaSource === 'function' && value instanceof scope.MediaSource) ||
      (typeof scope.ManagedMediaSource === 'function' && value instanceof scope.ManagedMediaSource)
    )
  }

  constructor() {
    const Ctor = native()
    if (typeof Ctor !== 'function') {
      throw new DOMException('this browser has no MediaSource or ManagedMediaSource', 'NotSupportedError')
    }
    return new Ctor() as unknown as MediaSourcePonyfill
  }
}

/**
 * `MediaSource`, the platform's class under the platform's name, falling back to
 * `ManagedMediaSource` where `MediaSource` is absent (iPhone WebKit since iOS 17.1). Exported from
 * the root or from `@banou/ponyfill/media-source`.
 *
 * ## What was measured, on what, and when
 *
 * 2026-11-25, one Linux machine, headless and muted: Chrome 156, Firefox 157.0, and WebKit
 * 26.5 in Playwright's container (`https://rig.test/` origin):
 *
 * | | Chrome 156 | Firefox 157 | WebKit 26.5 (Playwright) |
 * | --- | --- | --- | --- |
 * | `MediaSource` | present | present | present |
 * | `ManagedMediaSource` | absent | absent | present (`instanceof MediaSource` true) |
 * | `MediaSource.canConstructInDedicatedWorker` | `true` | absent | absent |
 * | `URL.createObjectURL(source)` opens `sourceopen` | yes | yes | yes (with HTTPS origin; fails with error code 4 on `null` origin) |
 * | `video.srcObject = source` | throws `TypeError` | throws `TypeError` | opens `sourceopen` |
 * | `video.disableRemotePlayback` | `true` (`boolean`) | absent | absent |
 *
 * 2026-12-23, Safari in the simulators of an iPhone 17 (iOS 26.5) and an iPad A16 (iPadOS 26.5): the
 * iPhone has no `MediaSource` and only `ManagedMediaSource`, the iPad has both. Attaching a
 * `ManagedMediaSource` also requires `video.disableRemotePlayback = true` (or a secondary AirPlay
 * `<source>`) before assigning the source, or `sourceopen` does not fire and nothing says so; that
 * stays on the caller that owns the media element, and `'streaming' in source` detects when a
 * `ManagedMediaSource` was returned. How it behaves from then on is in the README.
 *
 * ## The pick
 *
 * Reads `globalThis.MediaSource ?? globalThis.ManagedMediaSource` dynamically on each static call
 * and construction (never cached at module load so test stubs and runtime codec filters still apply),
 * returning a native `MediaSource` or `ManagedMediaSource` instance. `isTypeSupported` returns
 * `false` when neither exists, and `new MediaSource()` throws `NotSupportedError` (a worker without
 * MSE, Node).
 *
 * What it does not do: because the constructor resolves globals on each call, `MediaSource.prototype`
 * is not the platform prototype, and subclassing `class Custom extends MediaSource {}` returns a
 * native instance without subclass methods.
 */
export type MediaSource = NativeMediaSource
export const MediaSource: NativeMediaSourceConstructor = MediaSourcePonyfill as unknown as NativeMediaSourceConstructor

const STALL_SAMPLE_MS = 150
const MIN_CLOCK_ADVANCE = 0.005
const MIN_PLAYBACK_RATE = 0.25

const activeWatches = new WeakMap<HTMLMediaElement, () => void>()

/**
 * `HTMLMediaElement.play()`, taking the media element first, recovering from WebKit's frozen
 * playback clock when an initial seek overlaps pending buffered data at `play()`. Exported from
 * `@banou/ponyfill/media-source` only, as a method of an element the caller holds (see the root
 * entry).
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-14, macOS (`banou-mac`), headless and muted (`https://rig.test/` origin), appending a
 * fragmented MP4 init segment + first 2 s fragment, calling `play()` + seeking while remaining
 * fragments and `endOfStream()` follow. WebKit 26.5 vs Chromium 151.0.7922.34 (Playwright macOS
 * Firefox Nightly failed headless launch and was not measured):
 *
 * | case on fragmented MP4 startup | Chromium 151 | WebKit 26.5 |
 * | --- | --- | --- |
 * | ordinary A/V HLS with `elst` (H.264 Main + AAC, `0.267s` / `0.4s` / `2.0s`) | `0/24` stalled | `17/36` stalled (`5/12`, `8/12`, `4/12`) |
 * | ordinary A/V fMP4 without `elst` (`0.4s` / `2.0s`) | not measured | `14/24` stalled (`9/12`, `5/12`) |
 * | video-only H.264 Main (`tiles.mp4`, `elst`, `0.267s` / `0.4s` / `2.0s`) | `0/24` stalled | `19/36` stalled (`9/12`, `9/12`, `1/12`) |
 * | video-only zero-start no-B-frames (`0.4s` / `2.0s`) | not measured | `17/24` stalled (`7/12`, `10/12`) |
 * | `ManagedMediaSource` via `srcObject` (`tiles.mp4`, `0.4s`) | absent | `5/12` stalled (`7/12` in recovery set) |
 * | `seg0` only, no further appends or `endOfStream()` (`0.4s`) | not measured | `3/12` stalled (`readyState` 3) |
 * | awaiting `seeked` before calling `play()` (`0.4s`) | `0/12` stalled | `0/12` stalled |
 *
 * On stalled trials, WebKit resolves `play()` and fires `seeked` and `playing` while leaving
 * `readyState: 4`, `paused: false`, `seeking: false`, and `playbackRate: 1`, yet `currentTime`
 * stops moving after 2 to 24 decoded frames.
 *
 * Recovery methods tested on stalled WebKit 26.5 trials (`1000ms` or `2000ms` after start):
 * synchronous `pause(); play()` recovered `4/6` and left `2/6` stalled; async `pause()` + 20 ms +
 * `play()` recovered `9/9`; same-position `currentTime = currentTime` recovered `16/16`; toggling
 * `playbackRate = 0` then restoring `playbackRate` recovered `9/9` without dispatching `seeking`
 * or `seeked`.
 *
 * ## The pick
 *
 * Calls `media.play()` synchronously (keeping any user activation) and returns its promise directly
 * without delaying startup. Once `media.play()` resolves, a two-step watchdog samples `currentTime`
 * at 150 ms and 300 ms while `readyState >= 3`, `!paused`, `!seeking`, `!ended`, `!error`,
 * `playbackRate >= 0.25`, the document is not hidden, the active source is unchanged, `seekable`
 * is non-empty, and `buffered` still holds media ahead (`start <= t + 0.5` to cover container edit
 * shifts, `end > t + 0.1`, away from EOF). If the clock did not advance by `0.005` s between resolve
 * and 300 ms, it toggles `playbackRate` to `0` and restores it once.
 *
 * Any intentional `pause`, post-resolve `seeking`, `emptied`, `abort`, `error`, `ended`, rate drop
 * below `0.25`, or subsequent `play(media)` call cancels the watchdog immediately.
 */
export const play = (media: HTMLMediaElement): Promise<void> => {
  activeWatches.get(media)?.()

  const cleanup: Array<() => void> = []
  let cancelled = false
  let timer1: ReturnType<typeof setTimeout> | undefined
  let timer2: ReturnType<typeof setTimeout> | undefined

  const cancel = () => {
    if (cancelled) return
    cancelled = true
    if (timer1 !== undefined) clearTimeout(timer1)
    if (timer2 !== undefined) clearTimeout(timer2)
    timer1 = undefined
    timer2 = undefined
    while (cleanup.length > 0) cleanup.pop()?.()
    if (activeWatches.get(media) === cancel) activeWatches.delete(media)
  }

  activeWatches.set(media, cancel)

  const listenCancel = (event: string, guard?: () => boolean) => {
    const onEvent = () => {
      if (!guard || guard()) cancel()
    }
    media.addEventListener(event, onEvent)
    cleanup.push(() => media.removeEventListener(event, onEvent))
  }

  // Catch pause/abort/teardown while play() is pending; defer 'seeking' and 'ratechange' until
  // resolve so an initial seek issued alongside play() does not cancel recovery before start.
  for (const event of ['pause', 'emptied', 'abort', 'error', 'ended']) {
    listenCancel(event)
  }

  const arm = () => {
    if (cancelled) return
    const resolvedSrc = media.currentSrc
    const resolvedSrcObject = media.srcObject
    const resolvedTime = media.currentTime
    if (
      media.paused ||
      media.ended ||
      media.error ||
      media.playbackRate < MIN_PLAYBACK_RATE ||
      (!resolvedSrc && !resolvedSrcObject)
    ) {
      cancel()
      return
    }

    listenCancel('seeking')
    listenCancel('ratechange', () => media.playbackRate < MIN_PLAYBACK_RATE)

    const hasBufferedAhead = (): boolean => {
      try {
        if (!media.seekable || media.seekable.length === 0) return false
        const t = media.currentTime
        if (!Number.isFinite(t)) return false
        if (Number.isFinite(media.duration) && t >= media.duration - 0.1) return false
        const buffered = media.buffered
        for (let i = 0; i < buffered.length; i++) {
          if (buffered.start(i) <= t + 0.5 && buffered.end(i) > t + 0.1) return true
        }
        return false
      } catch {
        return false
      }
    }

    const isEligible = (): boolean =>
      !cancelled &&
      media.readyState >= 3 &&
      !media.paused &&
      !media.seeking &&
      !media.ended &&
      !media.error &&
      media.playbackRate >= MIN_PLAYBACK_RATE &&
      media.ownerDocument?.visibilityState !== 'hidden' &&
      media.currentSrc === resolvedSrc &&
      media.srcObject === resolvedSrcObject &&
      hasBufferedAhead()

    timer1 = setTimeout(() => {
      if (!isEligible()) {
        cancel()
        return
      }
      const t1 = media.currentTime
      if (Math.abs(t1 - resolvedTime) >= MIN_CLOCK_ADVANCE) {
        cancel()
        return
      }
      timer2 = setTimeout(() => {
        if (!isEligible()) {
          cancel()
          return
        }
        const t2 = media.currentTime
        if (Math.abs(t2 - t1) < MIN_CLOCK_ADVANCE) {
          const rate = media.playbackRate
          cancel()
          try {
            media.playbackRate = 0
          } finally {
            try {
              media.playbackRate = rate
            } catch {}
          }
        } else {
          cancel()
        }
      }, STALL_SAMPLE_MS)
    }, STALL_SAMPLE_MS)
  }

  const pending = media.play()
  return pending.then(
    () => {
      arm()
    },
    (error: unknown) => {
      cancel()
      throw error
    },
  )
}

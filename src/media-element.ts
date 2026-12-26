import { isWebKit } from './webkit'

const taken = new WeakSet<HTMLMediaElement>()

/** Has the next press on the page, or one that is still fresh, count for this element too. */
const countPress = (element: HTMLMediaElement) => {
  // the wait for a press keeps no element that the page has dropped
  const held = new WeakRef(element)
  const counted = new AbortController()
  const count = () => {
    if (!navigator.userActivation?.isActive) return
    counted.abort()
    const media = held.deref()
    if (!media) return
    // each lifts the rule for good, and nothing is seen or heard of it. With nothing loaded `play()` would lift nothing
    // after an error, and would keep a film still that the same press puts in
    if (!media.paused && media.readyState) media.play().catch(() => {})
    else {
      // `muted` would start one with `autoplay`, and `autoplay` would load one without
      const flag = media.autoplay ? 'autoplay' : 'muted'
      media[flag] = !media[flag]
      media[flag] = !media[flag]
    }
  }
  for (const type of ['pointerup', 'click', 'keydown']) addEventListener(type, count, { capture: true, signal: counted.signal })
  count()
}

/**
 * Sets `HTMLMediaElement.muted`, taking the element first, so that in Safari too one press anywhere on the
 * page lets scripts turn sound on. From `@banou/ponyfill/media-element` only, as an attribute of an object
 * the caller holds (see the root entry). Its first call takes the element, so make it as the element is made.
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-26, with real presses: Safari 27.2 on a Mac, and in the simulator on an iPhone 17 (iOS 26.5 and 27.2)
 * and an iPad A16 (iPadOS 27.2), which all did the same. Chromium 151 and Firefox 153, with the rule for sound that
 * people's browsers have. A script turns on the sound of a silent video, 7 s after a press elsewhere on the page:
 *
 * | the video | Safari | Safari with `setMuted` | Chromium, Firefox |
 * | --- | --- | --- | --- |
 * | played at the press | pauses | plays on | plays on |
 * | was empty then, and was filled and started later | pauses | plays on | plays on |
 * | was paused, and is started with sound | `NotAllowedError` | plays | plays |
 * | was made 1.3 s after the press | plays on | plays on | plays on |
 * | was made 7 s after the press | pauses | pauses | plays on |
 * | nobody pressed | pauses | pauses | pauses |
 *
 * No error tells of the pause, only its event. A film fed through `MediaSource` is no different.
 *
 * WebKit wants the press for the very element: that it is made, played or loaded, or its `muted` or `autoplay`
 * changed, within 5 s after one (since Safari 17, by its source). From then on it never asks again.
 *
 * ## The pick
 *
 * In WebKit the element waits for the next press on the page, or takes one that is still fresh. Then `play()` is
 * called on one that plays, and on any other `muted` is turned over and back, which sends two `volumechange`. One
 * with the `autoplay` attribute has that turned over and back instead. Everywhere else only `muted` is set.
 *
 * Each has its place (Safari 27.2). `play()` on an empty video keeps a film still that the same press puts in, and
 * after an error it lifts nothing. `muted` starts a video whose `autoplay` was refused. `autoplay` makes one with
 * `preload="none"` load.
 *
 * Left as they are: a video made long after the last press, which has to wait for another one, and a press inside a
 * frame, which its page does not see.
 */
export const setMuted = (media: HTMLMediaElement, muted: boolean): void => {
  if (isWebKit() && !taken.has(media)) {
    taken.add(media)
    countPress(media)
  }
  media.muted = muted
}

const borrowed = new WeakMap<HTMLVideoElement, () => void>()
const noop = () => {}
type Opener = Window & { documentPictureInPicture?: { readonly window: Window | null, requestWindow: unknown } }

/**
 * Keep a video playing with sound in the tab's Document Picture-in-Picture window. Call in the opener,
 * before or after moving the video. The returned function removes the wrappers from this video alone.
 *
 * 2026-12-27, Chromium 151 and Firefox 153: the click that opens the window does not count inside it.
 * Until the window has its own activation, play() with sound rejects with NotAllowedError. Unmuting or
 * changing volume pauses even a playing video. A MediaSource keeps playing across a move to the opener
 * and back, so run just the call or setter there and restore the video before returning.
 *
 * WebKit 26.5 has no such window. Leave it, unrelated documents and the video's own overrides alone.
 */
export const borrowPress = (video: HTMLVideoElement): (() => void) => {
  const api = typeof window === 'undefined' ? undefined : (window as Opener).documentPictureInPicture
  if (typeof api?.requestWindow !== 'function' || window.top !== window) return noop
  const attached = borrowed.get(video)
  if (attached) return attached

  const inTab = <T>(act: () => T) => {
    const { ownerDocument, parentNode, nextSibling } = video
    const view = ownerDocument.defaultView
    if (!parentNode || !view || view === window || view !== api.window || view.navigator.userActivation?.hasBeenActive !== false) return act()
    document.body.append(video)
    try {
      return act()
    } finally {
      parentNode.insertBefore(video, nextSibling)
    }
  }

  const setter = (key: 'muted' | 'volume') => {
    const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, key)!
    return { get: native.get!.bind(video), set: (value: unknown) => inTab(() => native.set!.call(video, value)) }
  }
  const wrappers: PropertyDescriptorMap = {
    play: { writable: true, value: () => inTab(() => HTMLMediaElement.prototype.play.call(video)) },
    muted: setter('muted'),
    volume: setter('volume'),
  }
  for (const [key, wrapper] of Object.entries(wrappers)) {
    if (!Object.hasOwn(video, key)) Object.defineProperty(video, key, { configurable: true, ...wrapper })
  }
  const detach = () => {
    if (borrowed.get(video) !== detach) return
    borrowed.delete(video)
    for (const [key, wrapper] of Object.entries(wrappers)) {
      const current = Object.getOwnPropertyDescriptor(video, key)
      if (current && current.value === wrapper.value && current.set === wrapper.set) Reflect.deleteProperty(video, key)
    }
  }
  borrowed.set(video, detach)
  return detach
}

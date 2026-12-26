import type { Browser, JSHandle } from 'playwright-core'
import type * as Entry from '../src/media-element'

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test'
import { borrowPress } from '../src/media-element'
import { built } from './built'
import { engines } from './engines'

it('returns a cleanup function even outside a window', () => {
  const video = {} as HTMLVideoElement
  const detach = borrowPress(video)
  expect(borrowPress(video)).toBe(detach)
  detach()
  expect(Object.getOwnPropertyNames(video)).toEqual([])
})

const film = readFileSync(join(import.meta.dirname, 'fixtures', 'av-mse-sample.mp4'))

// Once the window opens even a Playwright evaluation can activate it. Only the page observes it.
const floating = `<!doctype html><button style="width:120px;height:40px">Open</button>
<script type="module">
import { borrowPress } from '/media-element.js'

const bytes = await (await fetch('/film.mp4')).arrayBuffer()
const make = async () => {
  const video = document.createElement('video')
  document.body.append(video)
  const source = new MediaSource()
  const open = new Promise(resolve => source.onsourceopen = resolve)
  video.src = URL.createObjectURL(source)
  await open
  const buffer = source.addSourceBuffer('video/mp4; codecs="avc1.4d400a, mp4a.40.2"')
  const ready = new Promise((resolve, reject) => {
    buffer.onupdateend = resolve
    buffer.onerror = reject
  })
  buffer.appendBuffer(bytes)
  await ready
  return video
}

const run = async () => {
  const win = await documentPictureInPicture.requestWindow()
  const videos = await Promise.all([make(), make(), make()])
  const [start, unmute, adjust] = videos
  const stage = document.createElement('div')
  stage.append(...videos)
  document.body.append(stage)
  unmute.muted = true
  await Promise.all([unmute.play(), adjust.play()])
  const wrap = location.hash === '#wrapped' ? borrowPress : () => () => {}
  const first = wrap(start)
  win.document.body.append(stage)
  const second = wrap(unmute)
  const third = wrap(adjust)
  const inPlace = () => videos.every((v, i) => v.ownerDocument === win.document && stage.children[i] === v)
  const pressed = () => win.navigator.userActivation.hasBeenActive
  const before = { pressed: pressed(), paused: videos.map(v => v.paused) }
  const times = videos.map(v => v.currentTime)
  const result = start.play().then(() => 'playing', err => err.name)
  const restored = [inPlace()]
  unmute.muted = false
  restored.push(inPlace())
  adjust.volume = 0.5
  restored.push(inPlace())
  let badVolume
  try { adjust.volume = 2 } catch (err) { badVolume = err.name }
  restored.push(inPlace())
  const play = await result
  const advanced = () => videos.every((v, i) => v.currentTime > times[i] + 0.1)
  for (let n = 0; n < 50 && play === 'playing' && !advanced(); n++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const after = {
    pressed: pressed(), play, paused: videos.map(v => v.paused),
    muted: unmute.muted, volume: adjust.volume,
    advanced: advanced(),
  }
  first()
  second()
  third()
  start.pause()
  const cleaned = await start.play().then(() => 'playing', err => err.name)
  // Closing the opener at the same time can race Firefox's tab cleanup.
  const closed = new Promise(resolve => win.addEventListener('pagehide', resolve, { once: true }))
  win.close()
  await closed
  return { before, restored, badVolume, after, cleaned }
}
document.querySelector('button').onclick = () => run()
  .catch(error => String(error))
  .then(result => console.log('result ' + JSON.stringify(result)))
console.log('ready')
</script>`

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`borrowPress in ${engine}`, () => {
    let browser: Browser
    beforeAll(async () => { browser = await launch!() }, 60_000)
    afterAll(async () => { await browser?.close() })

    const open = async (html: string) => {
      const modules = await built
      const page = await browser.newPage()
      await page.route('**/*', route => {
        const path = new URL(route.request().url()).pathname
        if (path === '/film.mp4') return route.fulfill({ contentType: 'video/mp4', body: film })
        if (modules.has(path)) return route.fulfill({ contentType: 'text/javascript', body: modules.get(path) })
        return route.fulfill({ contentType: 'text/html', body: html })
      })
      return page
    }

    it('leaves other documents alone and removes only its own wrappers', async () => {
      const page = await open('<!doctype html><iframe></iframe><video></video>')
      try {
        await page.goto('https://rig.test/')
        const entry = await page.evaluateHandle('import("/media-element.js")') as JSHandle<typeof Entry>
        const result = await page.evaluate(({ borrowPress }) => {
          const video = document.querySelector('video')!
          const existing = () => Promise.resolve()
          video.play = existing
          const off = borrowPress(video)
          const preserved = video.play === existing
          off()
          const kept = video.play === existing
          Reflect.deleteProperty(video, 'play')
          const detach = borrowPress(video)
          const again = borrowPress(video)
          const own = () => ['play', 'muted', 'volume'].filter(key => Object.hasOwn(video, key))
          const attached = own()
          const other = document.querySelector('iframe')!.contentDocument!.body
          other.append(video)
          const observer = new MutationObserver(() => {})
          observer.observe(other, { childList: true })
          video.volume = 0.6
          const moved = observer.takeRecords().length
          observer.disconnect()
          detach()
          again()
          const restored = own()
          const last = borrowPress(video)
          detach()
          const reattached = own()
          video.play = existing
          last()
          return { preserved, kept, attached, same: again === detach, moved, restored, reattached, later: video.play === existing }
        }, entry)
        const attached = engine === 'WebKit' ? [] : ['play', 'muted', 'volume']
        expect(result).toEqual({ preserved: true, kept: true, attached, same: true, moved: 0, restored: [], reattached: attached, later: true })
      } finally {
        await page.close()
      }
    }, 30_000)

    it.skipIf(engine === 'WebKit')('plays, unmutes and adjusts volume in an unpressed floating window only while attached', async () => {
      const run = async (mode: string) => {
        const page = await open(floating)
        try {
          const ready = page.waitForEvent('console', { predicate: message => message.text() === 'ready', timeout: 10_000 })
          await page.goto('https://rig.test/#' + mode)
          await ready
          const report = page.waitForEvent('console', { predicate: message => message.text().startsWith('result '), timeout: 15_000 })
          await page.mouse.click(30, 20)
          return JSON.parse((await report).text().slice(7))
        } finally {
          await page.close()
        }
      }
      const common = {
        before: { pressed: false, paused: [true, false, false] },
        restored: [true, true, true, true],
        badVolume: 'IndexSizeError',
        cleaned: 'NotAllowedError',
      }
      const sound = { pressed: false, muted: false, volume: 0.5 }
      expect(await run('control')).toEqual({
        ...common, after: { ...sound, play: 'NotAllowedError', paused: [true, true, true], advanced: false },
      })
      expect(await run('wrapped')).toEqual({
        ...common, after: { ...sound, play: 'playing', paused: [false, false, false], advanced: true },
      })
    }, 60_000)
  })
}

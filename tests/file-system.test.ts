import type { Browser, JSHandle } from 'playwright-core'

import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vite-plus/test'

import { createSyncAccessHandle, entries, getAsFileSystemHandle, showDirectoryPicker, showOpenFilePicker, showSaveFilePicker, truncate, write } from '../src/file-system'
import { built } from './built'
import { engines } from './engines'

/**
 * The pickers, driven without a browser.
 *
 * The engine facts they are built on were measured with one, and are recorded in the module: two
 * engines of three have no picker at all, all three carry `webkitdirectory` and the input's `cancel`
 * event, all three refuse to clone an object holding its methods as own properties, and all three
 * disagree about the order a directory input hands files over in. What is checked here is that the
 * code does the thing those measurements argue for, on every path including the ones a browser makes
 * awkward to reach: a cancel, a cross origin frame, an empty folder, a document that is not there.
 */
afterEach(() => { vi.unstubAllGlobals() })

const fileWithPath = (path: string, bytes = 1): File => {
  const name = path.split('/').pop()!
  const file = new File([new Uint8Array(bytes)], name)
  Object.defineProperty(file, 'webkitRelativePath', { value: path.includes('/') ? path : '' })
  return file
}

type FakeInput = {
  type: string
  multiple: boolean
  accept: string
  webkitdirectory: boolean
  style: { display: string }
  files: File[] | null
  attributes: Record<string, string>
  attached: boolean
  fire: (event: 'change' | 'cancel') => void
}

/**
 * A document whose one input answers the click however the test says, so every branch is reachable.
 *
 * `answer` runs on `click()`, which is where a real picker would open, and the test decides what
 * comes back: files, a cancel, or nothing at all for the case where the promise must simply stay
 * pending rather than resolving to something invented.
 */
const stubDocument = (answer: (input: FakeInput) => void) => {
  const made: FakeInput[] = []
  const listeners = new Map<FakeInput, Map<string, () => void>>()
  const document = {
    createElement: () => {
      const input: FakeInput = {
        type: '', multiple: false, accept: '', webkitdirectory: false,
        style: { display: '' }, files: null, attributes: {}, attached: false,
        fire: (event) => listeners.get(input)?.get(event)?.(),
      }
      const own = new Map<string, () => void>()
      listeners.set(input, own)
      Object.assign(input, {
        setAttribute: (key: string, value: string) => { input.attributes[key] = value },
        addEventListener: (name: string, fn: () => void) => own.set(name, fn),
        remove: () => { input.attached = false },
        click: () => answer(input),
      })
      made.push(input)
      return input
    },
    body: { append: (input: FakeInput) => { input.attached = true } },
  }
  vi.stubGlobal('document', document)
  return made
}

/** A window that is not framed, which is the ordinary case and the one the natives are used in. */
const topLevel = () => {
  const w: { self?: unknown, top?: unknown } = {}
  w.self = w
  w.top = w
  vi.stubGlobal('window', w)
}

const framed = () => {
  vi.stubGlobal('window', {
    self: {},
    top: { get location (): never { throw new DOMException('blocked', 'SecurityError') } },
  })
}

describe('showSaveFilePicker refuses before it spends the gesture', () => {
  it('delegates where the platform can actually show one', async () => {
    const handle = { kind: 'file', name: 'x.mkv' }
    const seen: unknown[] = []
    topLevel()
    vi.stubGlobal('showSaveFilePicker', async (o: unknown) => { seen.push(o); return handle })
    await expect(showSaveFilePicker({ suggestedName: 'x.mkv' })).resolves.toBe(handle)
    expect(seen, 'the options go through untouched').toEqual([{ suggestedName: 'x.mkv' }])
  })

  /**
   * THE ORDERING THAT MATTERS. The platform would reject this too, but only after consuming part of
   * the click, so the fallback the caller reaches for next can fail as well.
   */
  it('refuses a cross origin frame without calling the platform at all', async () => {
    let called = 0
    framed()
    vi.stubGlobal('showSaveFilePicker', async () => { called++; return {} })
    await expect(showSaveFilePicker()).rejects.toThrow(/cross origin/)
    expect(called, 'the gesture must not have been spent').toBe(0)
  })

  it('refuses where the engine has no picker, and never falls back to a download', async () => {
    topLevel()
    vi.stubGlobal('showSaveFilePicker', undefined)
    const made = stubDocument(() => { throw new Error('a save must never open an input') })
    await expect(showSaveFilePicker()).rejects.toThrow(/no file save picker/)
    expect(made, 'saving has no fallback on purpose').toEqual([])
  })

  /**
   * `NotAllowedError` and never `AbortError`. The platform uses `AbortError` for the PERSON
   * cancelling, and a caller that cannot tell those apart shows a failure for something somebody
   * chose to do.
   */
  it('names its refusals so a caller cannot mistake them for a cancel', async () => {
    framed()
    vi.stubGlobal('showSaveFilePicker', undefined)
    await expect(showSaveFilePicker()).rejects.toMatchObject({ name: 'NotAllowedError' })
    topLevel()
    await expect(showSaveFilePicker()).rejects.toMatchObject({ name: 'NotAllowedError' })
  })

  it('treats a same origin ancestor as fine, since only another origin is refused', async () => {
    vi.stubGlobal('window', { self: {}, top: { location: { origin: 'https://example.test' } } })
    vi.stubGlobal('showSaveFilePicker', async () => 'ok')
    await expect(showSaveFilePicker()).resolves.toBe('ok')
  })
})

describe.each(Object.entries({ showOpenFilePicker, showDirectoryPicker, showSaveFilePicker }))('%s beside an open picker', (name, show) => {
  const refused = (text: string) => {
    topLevel()
    vi.stubGlobal(name, async () => { throw new DOMException(`Failed to execute '${name}' on 'Window': ${text}`, 'NotAllowedError') })
    return show()
  }

  // what Chromium 160 says of a second press
  it('is answered as a cancel, since this call chose nothing', async () => {
    await expect(refused('File picker already active.')).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('leaves any other refusal of the platform as it is', async () => {
    await expect(refused('User activation required.')).rejects.toMatchObject({ name: 'NotAllowedError', message: expect.stringContaining('User activation required.') })
  })
})

describe('showOpenFilePicker answers handles on every engine', () => {
  it('hands back the PLATFORM handle untouched where there is a picker', async () => {
    const native = { kind: 'file', name: 'real.mkv' }
    const seen: unknown[] = []
    topLevel()
    vi.stubGlobal('showOpenFilePicker', async (o: unknown) => { seen.push(o); return [native] })
    const [handle] = await showOpenFilePicker({ multiple: false })
    // identity, not shape: wrapping it would take away the one thing a native handle is worth having
    expect(handle).toBe(native)
    expect(seen).toEqual([{ multiple: false }])
  })

  it('opens an input where the engine has no picker, and answers the same shape', async () => {
    topLevel()
    vi.stubGlobal('showOpenFilePicker', undefined)
    stubDocument((input) => { input.files = [fileWithPath('E01.mkv', 7)]; input.fire('change') })
    const [handle] = await showOpenFilePicker()
    expect(handle!.kind).toBe('file')
    expect(handle!.name).toBe('E01.mkv')
    expect((await handle!.getFile()).size).toBe(7)
  })

  /**
   * The platform refuses a cross origin frame at CALL time, so trying it there spends part of the
   * click for nothing. An input still works in that frame, so this is strictly better than refusing.
   */
  it('skips a native picker it knows will refuse, and uses the input instead', async () => {
    let called = 0
    framed()
    vi.stubGlobal('showOpenFilePicker', async () => { called++; return [] })
    stubDocument((input) => { input.files = [fileWithPath('a.bin')]; input.fire('change') })
    const handles = await showOpenFilePicker()
    expect(called, 'the gesture must not have been spent on a refusal').toBe(0)
    expect(handles).toHaveLength(1)
  })

  it('rejects a dismissed picker as a cancel, with the platform name for it', async () => {
    topLevel()
    vi.stubGlobal('showOpenFilePicker', undefined)
    stubDocument((input) => input.fire('cancel'))
    await expect(showOpenFilePicker()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('takes the input back out of the document, whichever way the pick ended', async () => {
    topLevel()
    vi.stubGlobal('showOpenFilePicker', undefined)
    const picked = stubDocument((input) => { input.files = [fileWithPath('a.bin')]; input.fire('change') })
    await showOpenFilePicker()
    const cancelled = stubDocument((input) => input.fire('cancel'))
    await showOpenFilePicker().catch(() => {})
    expect([picked[0]!.attached, cancelled[0]!.attached], 'one element per pick would be left behind').toEqual([false, false])
    expect([picked[0]!.style.display, picked[0]!.attributes['aria-hidden']]).toEqual(['none', 'true'])
  })

  it('carries multiple and the accepted types onto the input', async () => {
    topLevel()
    vi.stubGlobal('showOpenFilePicker', undefined)
    const made = stubDocument((input) => { input.files = []; input.fire('change') })
    await showOpenFilePicker({
      multiple: true,
      types: [{ description: 'video', accept: { 'video/x-matroska': ['.mkv'], '*/*': ['.bin'] } }],
    })
    expect(made[0]).toMatchObject({ type: 'file', multiple: true, webkitdirectory: false })
    // both halves of each entry, and no `*` pattern, which filters nothing while claiming it does
    expect(made[0]!.accept.split(',').sort()).toEqual(['.bin', '.mkv', 'video/x-matroska'])
  })

  it('leaves the types out on an iPhone or iPad, which greys out the files it has no kind for', async () => {
    topLevel()
    vi.stubGlobal('showOpenFilePicker', undefined)
    const made = stubDocument((input) => { input.files = []; input.fire('change') })
    for (const maxTouchPoints of [0, 5]) {
      vi.stubGlobal('navigator', { vendor: 'Apple Computer, Inc.', maxTouchPoints })
      await showOpenFilePicker({ types: [{ accept: { 'text/plain': ['.srt'] } }] })
    }
    expect(made.map(({ accept }) => accept)).toEqual(['text/plain,.srt', ''])
  })

  it('refuses rather than hanging where there is no document to open one from', async () => {
    topLevel()
    vi.stubGlobal('showOpenFilePicker', undefined)
    vi.stubGlobal('document', undefined)
    await expect(showOpenFilePicker()).rejects.toMatchObject({ name: 'NotAllowedError' })
  })
})

/** A folder with these files, picked through an input. */
const pickTree = (paths: string[]) => {
  topLevel()
  vi.stubGlobal('showDirectoryPicker', undefined)
  stubDocument((input) => {
    // any other input hands over no folder
    if (input.type !== 'file' || !input.webkitdirectory) return input.fire('cancel')
    input.files = paths.map((p) => fileWithPath(p))
    input.fire('change')
  })
  return showDirectoryPicker()
}

describe('showDirectoryPicker rebuilds the tree the platform would have given', () => {
  const namesOf = async (directory: FileSystemDirectoryHandle) => {
    const out: string[] = []
    for await (const [name] of directory.entries()) out.push(name)
    return out
  }

  it('hands back the PLATFORM handle untouched where there is a picker', async () => {
    const native = { kind: 'directory', name: 'real' }
    topLevel()
    vi.stubGlobal('showDirectoryPicker', async () => native)
    expect(await showDirectoryPicker({ mode: 'read' })).toBe(native)
  })

  it('names the root after the picked folder and drops it from every path under it', async () => {
    const root = await pickTree(['Pack/a.bin', 'Pack/Subs/E01.ass'])
    expect(root.kind).toBe('directory')
    expect(root.name, 'the first segment is the folder itself, not a directory inside it').toBe('Pack')
    expect(await namesOf(root)).toEqual(['Subs', 'a.bin'])
    const subs = await root.getDirectoryHandle('Subs')
    expect(await namesOf(subs)).toEqual(['E01.ass'])
  })

  /**
   * THE PICK. The same tree comes out of an input in one order on Chromium and the opposite on
   * Firefox and WebKit, measured 2026-09-03, so the order is chosen here rather than inherited.
   */
  it('iterates in one order whatever order the engine handed the files over in', async () => {
    const forwards = await pickTree(['P/a.bin', 'P/b.bin', 'P/c.bin'])
    const backwards = await pickTree(['P/c.bin', 'P/b.bin', 'P/a.bin'])
    expect(await namesOf(forwards)).toEqual(['a.bin', 'b.bin', 'c.bin'])
    expect(await namesOf(backwards)).toEqual(await namesOf(forwards))
  })

  it('answers the SAME handle for the same entry, so isSameEntry means something', async () => {
    const root = await pickTree(['P/a.bin'])
    const one = await root.getFileHandle('a.bin')
    const two = await root.getFileHandle('a.bin')
    expect(one).toBe(two)
    expect(await one.isSameEntry(two)).toBe(true)
    expect(await one.isSameEntry(root as unknown as FileSystemFileHandle)).toBe(false)
  })

  it('keys values(), keys() and the async iterator off the same order', async () => {
    const root = await pickTree(['P/b.bin', 'P/a.bin'])
    const keys: string[] = []
    for await (const key of root.keys()) keys.push(key)
    const values: string[] = []
    for await (const value of root.values()) values.push(value.name)
    const iterated: string[] = []
    for await (const [name] of root) iterated.push(name)
    expect([keys, values, iterated]).toEqual([['a.bin', 'b.bin'], ['a.bin', 'b.bin'], ['a.bin', 'b.bin']])
  })

  it('reports a missing entry and a wrong kind the way the platform names them', async () => {
    const root = await pickTree(['P/a.bin', 'P/Subs/E01.ass'])
    await expect(root.getFileHandle('nope')).rejects.toMatchObject({ name: 'NotFoundError' })
    await expect(root.getFileHandle('Subs')).rejects.toMatchObject({ name: 'TypeMismatchError' })
    await expect(root.getDirectoryHandle('a.bin')).rejects.toMatchObject({ name: 'TypeMismatchError' })
  })

  it('resolves a descendant to its path, and something else to null', async () => {
    const root = await pickTree(['P/Subs/E01.ass'])
    const subs = await root.getDirectoryHandle('Subs')
    const leaf = await subs.getFileHandle('E01.ass')
    expect(await root.resolve(leaf)).toEqual(['Subs', 'E01.ass'])
    expect(await root.resolve(root)).toEqual([])
    expect(await root.resolve({ kind: 'file' } as unknown as FileSystemFileHandle)).toBe(null)
  })

  it('reports an empty folder as an empty folder rather than a cancel', async () => {
    const root = await pickTree([])
    expect(root.kind).toBe('directory')
    // the name only ever comes from a file's path, so a folder with none cannot supply one
    expect(root.name).toBe('')
    expect(await namesOf(root)).toEqual([])
  })

  it('lets a path win over a file of the same name, since a path proves it is a folder', async () => {
    const root = await pickTree(['P/x', 'P/x/inner.bin'])
    const x = await root.getDirectoryHandle('x')
    expect(await namesOf(x)).toEqual(['inner.bin'])
  })
})

describe('what a wrapped handle refuses, which is everything that writes', () => {
  it('refuses a write to a chosen folder at the ASK, without opening anything', async () => {
    topLevel()
    vi.stubGlobal('showDirectoryPicker', undefined)
    const made = stubDocument(() => { throw new Error('nothing to open: there is no write route') })
    await expect(showDirectoryPicker({ mode: 'readwrite' })).rejects.toMatchObject({ name: 'NotAllowedError' })
    expect(made, 'a handle whose every write fails later is worse than a refusal now').toEqual([])
  })

  it('refuses createWritable, removeEntry and every create', async () => {
    const root = await pickTree(['P/a.bin'])
    const file = await root.getFileHandle('a.bin')
    await expect(file.createWritable()).rejects.toMatchObject({ name: 'NotAllowedError' })
    await expect(root.removeEntry('a.bin')).rejects.toMatchObject({ name: 'NotAllowedError' })
    await expect(root.getFileHandle('new.bin', { create: true })).rejects.toMatchObject({ name: 'NotAllowedError' })
    await expect(root.getDirectoryHandle('new', { create: true })).rejects.toMatchObject({ name: 'NotAllowedError' })
  })

  /**
   * THE ONE THAT CANNOT BE ABSORBED, so what is picked is how it fails.
   *
   * A native handle clones and comes back out of IndexedDB still usable. This one refers to a
   * snapshot and cannot. Left as an ordinary object it would clone SUCCESSFULLY, come back with its
   * prototype gone and every method with it, and fail after a reload with nothing pointing at the
   * pick. Own properties are what make the failure land here instead, on all three engines.
   */
  it('cannot be stored, and throws at the store rather than after the reload', async () => {
    const root = await pickTree(['P/a.bin'])
    const file = await root.getFileHandle('a.bin')
    for (const handle of [root, file]) {
      expect(() => structuredClone(handle), 'a silent clone is a dead handle later').toThrow()
      try { structuredClone(handle) } catch (error) { expect((error as Error).name).toBe('DataCloneError') }
    }
  })
})

describe('write', () => {
  // a sync access handle whose write lands `room` bytes at most, the way Firefox meets its quota
  const handle = (room: number) => {
    const calls: { length: number, at?: number }[] = []
    return {
      calls,
      write: (buffer: AllowSharedBufferSource, options?: { at?: number }) => {
        calls.push({ length: buffer.byteLength, at: options?.at })
        return Math.min(room, buffer.byteLength)
      },
    }
  }

  it('hands back the count when the whole buffer landed', () => {
    const h = handle(Infinity)
    expect(write(h, new Uint8Array(8), { at: 16 })).toBe(8)
    expect(h.calls).toEqual([{ length: 8, at: 16 }])
  })

  it('throws QuotaExceededError where Firefox returns 0 and throws nothing', () => {
    expect(() => write(handle(0), new Uint8Array(8 * 1024 * 1024), { at: 10_624_058_159 - 8 * 1024 * 1024 }))
      .toThrow(expect.objectContaining({ name: 'QuotaExceededError' }))
  })

  it('throws the same for a write that only partly fit', () => {
    // Firefox 157: 200 MiB into about 75 MiB of room returned 78,643,200
    expect(() => write(handle(78_643_200), new Uint8Array(200 * 1024 * 1024)))
      .toThrow(expect.objectContaining({ name: 'QuotaExceededError' }))
  })

  it('builds the refusal from the QuotaExceededError class where the platform has one', () => {
    class QuotaExceededError extends DOMException {
      constructor (message: string) { super(message, 'QuotaExceededError') }
    }
    vi.stubGlobal('QuotaExceededError', QuotaExceededError)
    expect(() => write(handle(0), new Uint8Array(8))).toThrow(QuotaExceededError)
  })

  it('lets a QuotaExceededError the engine throws through untouched', () => {
    const refused = new DOMException('over quota', 'QuotaExceededError')
    const h = { write: () => { throw refused } }
    expect(() => write(h, new Uint8Array(1))).toThrow(refused)
  })
})

describe('truncate', () => {
  const handle = (error?: unknown) => {
    const calls: number[] = []
    return {
      calls,
      truncate: (size: number) => {
        calls.push(size)
        if (error !== undefined) throw error
      },
    }
  }

  it('hands the length on and returns nothing', () => {
    const h = handle()
    expect(truncate(h, 14_393_009_905)).toBeUndefined()
    expect(h.calls).toEqual([14_393_009_905])
  })

  it('throws QuotaExceededError for Firefox\'s NS_ERROR_FILE_NO_DEVICE_SPACE', () => {
    // Firefox 159: a raw XPCOM exception with an empty message, neither an Error nor a DOMException
    const refused = { name: 'NS_ERROR_FILE_NO_DEVICE_SPACE', message: '', result: 0x80520010 }
    expect(() => truncate(handle(refused), 14_393_009_905))
      .toThrow(expect.objectContaining({
        name: 'QuotaExceededError',
        message: 'the storage quota refused 14393009905 bytes',
      }))
  })

  it('builds the refusal from the QuotaExceededError class where the platform has one', () => {
    class QuotaExceededError extends DOMException {
      constructor (message: string) { super(message, 'QuotaExceededError') }
    }
    vi.stubGlobal('QuotaExceededError', QuotaExceededError)
    expect(() => truncate(handle({ name: 'NS_ERROR_FILE_NO_DEVICE_SPACE', message: '' }), 8)).toThrow(QuotaExceededError)
  })

  it('lets every other error through untouched', () => {
    const locked = new DOMException('another handle is open', 'NoModificationAllowedError')
    expect(() => truncate(handle(locked), 8)).toThrow(locked)
    const refused = new DOMException('over quota', 'QuotaExceededError')
    expect(() => truncate(handle(refused), 8)).toThrow(refused)
  })
})

describe('createSyncAccessHandle', () => {
  setFlagsFromString('--expose_gc')
  const collect = runInNewContext('gc') as () => void

  /**
   * A file handle as Chromium 156 answers it: the ask is answered in a later task, after a
   * collection, and only if the handle object itself is still alive then. A handle that went takes
   * the answer with it, and the promise never settles.
   */
  const fileHandle = (answer: { access?: object, error?: Error } = { access: {} }) => {
    const asked: unknown[] = []
    return {
      asked,
      createSyncAccessHandle (options?: unknown) {
        asked.push(options)
        const held = new WeakRef(this)
        return new Promise<object>((resolve, reject) => {
          setTimeout(() => {
            collect()
            if (!held.deref()) return
            if (answer.error) reject(answer.error)
            else resolve(answer.access!)
          }, 0)
        })
      },
    }
  }

  const SILENT = Symbol('never settled')
  const within = <T>(ask: Promise<T>) =>
    Promise.race([ask, new Promise<typeof SILENT>((resolve) => { setTimeout(() => resolve(SILENT), 500) })])

  it('answers for a file handle nothing else holds', async () => {
    const access = {}
    const answers = await Promise.all(Array.from({ length: 5 }, () => within(createSyncAccessHandle(fileHandle({ access })))))
    expect(answers).toEqual([access, access, access, access, access])
  })

  it('the control: the same handle asked directly is never answered', async () => {
    const answers = await Promise.all(Array.from({ length: 5 }, () => within(fileHandle().createSyncAccessHandle())))
    expect(answers).toEqual([SILENT, SILENT, SILENT, SILENT, SILENT])
  })

  it('hands the options on, and the platform\'s refusal back untouched', async () => {
    const locked = new DOMException('another handle is open', 'NoModificationAllowedError')
    const file = fileHandle({ error: locked })
    await expect(createSyncAccessHandle(file, { mode: 'read-only' })).rejects.toBe(locked)
    expect(file.asked).toEqual([{ mode: 'read-only' }])
  })
})

type Module = {
  entries: typeof entries
  getAsFileSystemHandle: typeof getAsFileSystemHandle
  showOpenFilePicker: typeof showOpenFilePicker
  showDirectoryPicker: typeof showDirectoryPicker
}

for (const [engine, launch] of engines) {
  describe.skipIf(!launch)(`a handle of a dropped or picked file in ${engine}`, () => {
    let browser: Browser
    let modules: Map<string, string>
    let folder: string

    beforeAll(async () => {
      modules = await built
      browser = await launch!()
      if (engine !== 'Chromium') return
      folder = join(mkdtempSync(join(tmpdir(), 'drop-')), 'Show')
      mkdirSync(join(folder, 'Season 1', 'Subs'), { recursive: true })
      mkdirSync(join(folder, 'Locked'))
      // more than one hand over holds
      for (let n = 1; n <= 230; n++) writeFileSync(join(folder, 'Season 1', `Episode ${n}.mkv`), `film ${n}`)
      writeFileSync(join(folder, 'Season 1', 'Subs', 'Episode 1.srt'), 'subtitles')
      writeFileSync(join(folder, 'Locked', 'secret.txt'), 'x')
      chmodSync(join(folder, 'Locked'), 0)
    }, 60_000)

    afterAll(async () => {
      await browser?.close()
      if (!folder) return
      chmodSync(join(folder, 'Locked'), 0o700)
      rmSync(join(folder, '..'), { recursive: true })
    })

    /** What a page with the module makes of a file. */
    const withPage = async <T>(run: (page: Awaited<ReturnType<Browser['newPage']>>, module: JSHandle<Module>) => Promise<T>) => {
      const page = await browser.newPage()
      try {
        await page.route('https://rig.test/**', route => {
          const code = modules.get(new URL(route.request().url()).pathname)
          return code === undefined
            ? route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="height:400px">' })
            : route.fulfill({ contentType: 'text/javascript', body: code })
        })
        await page.goto('https://rig.test/')
        return await run(page, await page.evaluateHandle('import(\'/file-system.js\')') as JSHandle<Module>)
      } finally {
        await page.close()
      }
    }

    it('answers a file a script dropped, and null for text', async () => {
      const seen = await withPage((page, module) => page.evaluate(async ({ getAsFileSystemHandle: handleOf }) => {
        const transfer = new DataTransfer()
        transfer.items.add(new File(['content'], 'note.txt'))
        transfer.items.add('dragged text', 'text/plain')
        const [file, text] = await Promise.all(Array.from(transfer.items).map(handleOf))
        return { kind: file!.kind, name: file!.name, content: await (await (file as FileSystemFileHandle).getFile()).text(), text }
      }, module))
      expect(seen).toEqual({ kind: 'file', name: 'note.txt', content: 'content', text: null })
    }, 60_000)

    // not measured in WebKit
    it.skipIf(engine === 'WebKit')('lists a folder without what the browser itself writes as a file there is saved', async () => {
      const seen = await withPage((page, module) => page.evaluate(async ({ entries }) => {
        const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle('notes', { create: true })
        await folder.getDirectoryHandle('old', { create: true })
        const saving = await (await folder.getFileHandle('note.json', { create: true })).createWritable()
        const list = async (listing: AsyncIterable<[string, FileSystemHandle]>) => {
          const found = []
          for await (const [name, { kind }] of listing) found.push(`${kind} ${name}`)
          return found.sort()
        }
        const during = { ours: await list(entries(folder)), native: await list(folder.entries()) }
        await saving.close()
        return { ...during, after: await list(folder.entries()) }
      }, module))
      const there = ['directory old', 'file note.json']
      expect(seen).toEqual({ ours: there, native: engine === 'Chromium' ? [...there, 'file note.json.crswap'] : there, after: there })
    }, 60_000)

    it.each([
      ['a picked file', 'showOpenFilePicker', 'first part, '],
      ['a picked file that was still empty', 'showOpenFilePicker', ''],
      ['a file in a picked folder', 'showDirectoryPicker', 'first part, '],
    ] as const)('answers %s as it is now once it has changed on the disk, where the engine can', async (_, name, start) => {
      const place = mkdtempSync(join(tmpdir(), 'pick-'))
      const film = join(place, 'film.mkv')
      writeFileSync(film, start)
      try {
        const read = await withPage(async (page, module) => {
          await page.evaluate(([module, name]) => {
            Object.defineProperty(window, name, { value: undefined })
            document.addEventListener('click', () => { Object.assign(window, { picked: module[name]() }) }, { once: true })
          }, [module, name] as const)
          const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('body')])
          // not awaited: on a Mac Playwright can miss the event that it waits for after a folder
          void chooser.setFiles(name === 'showDirectoryPicker' ? place : film).catch(() => {})
          const content = () => page.evaluate(async () => {
            const picked = await (window as unknown as { picked: ReturnType<typeof showOpenFilePicker | typeof showDirectoryPicker> }).picked
            const handle = Array.isArray(picked) ? picked[0]! : await picked.getFileHandle('film.mkv')
            return (await handle.getFile()).text().catch(({ name }: Error) => name)
          })
          const before = await content()
          appendFileSync(film, 'second part')
          // the engines compare the second of the last change
          utimesSync(film, new Date(), new Date(Date.now() + 5_000))
          return [before, await content()]
        })
        expect(read).toEqual([start, engine === 'Chromium' ? 'NotReadableError' : `${start}second part`])
      } finally {
        rmSync(place, { recursive: true })
      }
    }, 60_000)

    it.skipIf(engine !== 'Chromium')('reads a dropped folder like the platform, without the platform\'s own call', async () => {
      const listing = (own: boolean) => withPage(async (page, module) => {
        await page.evaluate(([{ getAsFileSystemHandle: handleOf }, own]) => {
          if (!own) delete (DataTransferItem.prototype as { getAsFileSystemHandle?: unknown }).getAsFileSystemHandle
          document.addEventListener('dragover', event => event.preventDefault())
          const list = async (folder: FileSystemDirectoryHandle, path = ''): Promise<string[]> => {
            const found: string[] = []
            try {
              for await (const child of (folder as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }).values()) {
                if (child.kind === 'directory') found.push(`${path}${child.name}/`, ...await list(child as FileSystemDirectoryHandle, `${path}${child.name}/`))
                else found.push(`${path}${child.name}: ${await (await (child as FileSystemFileHandle).getFile()).text()}`)
              }
            } catch (error) {
              found.push(`${path} ${(error as Error).name}`)
            }
            return found.sort()
          }
          ;(window as { dropped?: unknown }).dropped = new Promise(done => document.addEventListener('drop', async event => {
            event.preventDefault()
            const [folder] = await Promise.all(Array.from(event.dataTransfer!.items).map(handleOf))
            done({ native: folder instanceof FileSystemDirectoryHandle, name: folder!.name, files: await list(folder as FileSystemDirectoryHandle) })
          }))
        }, [module, own] as const)
        const client = await page.context().newCDPSession(page)
        for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
          await client.send('Input.dispatchDragEvent', { type, x: 50, y: 50, data: { items: [], files: [folder], dragOperationsMask: 1 } })
        }
        return await page.evaluate(() => (window as { dropped?: unknown }).dropped) as { native: boolean, name: string, files: string[] }
      })
      const platform = await listing(true)
      const wrapped = await listing(false)
      expect(platform).toMatchObject({ native: true, name: 'Show' })
      expect(platform.files.length, 'not enough files to need a second hand over').toBeGreaterThan(200)
      expect(wrapped).toMatchObject({ native: false, name: 'Show' })
      // the one difference: a folder that cannot be read is empty
      expect(wrapped.files).toEqual(platform.files.filter(line => !line.startsWith('Locked/ ')))
    }, 60_000)
  })
}

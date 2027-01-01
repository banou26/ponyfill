import { isFirefoxRefusal, quotaExceeded } from './quota-exceeded'

/**
 * The File System Access pickers, with the same names and one behaviour picked for each.
 *
 * ## What was measured, on what, and when
 *
 * 2026-09-03, one machine, three engines driven headless through Playwright, same probe in each:
 *
 * | | Chromium 149 | Firefox 151 | WebKit 26 |
 * | --- | --- | --- | --- |
 * | `showOpenFilePicker` / `showDirectoryPicker` / `showSaveFilePicker` | all present | all absent | all absent |
 * | `FileSystemHandle` and friends as globals | present | present | ABSENT |
 * | `queryPermission` on a native handle | function | undefined | no handles to ask |
 * | `<input>.webkitdirectory` | yes | yes | yes |
 * | the input's `cancel` event | yes | yes | yes |
 * | an object holding its methods as OWN properties, cloned | DataCloneError | DataCloneError | DataCloneError |
 * | the same object with its methods on a PROTOTYPE, cloned | clones, silently | clones, silently | clones, silently |
 * | `<input webkitdirectory>` file order, same tree | `a.bin`, `sub/b.bin` | `sub/b.bin`, `a.bin` | `sub/b.bin`, `a.bin` |
 *
 * Four of those rows decide something below, and each is noted where it does.
 *
 * ## The divergence
 *
 * Two engines of three have NO picker at all, so an app that wants files from a person carries a
 * second route for them: an `<input type="file">`, a `File` where the others have a handle, and a
 * union type threaded through everything downstream. That union is the cost, and it is paid in every
 * file the bytes pass through rather than at the boundary where the difference actually is.
 *
 * `showSaveFilePicker` diverges a second way, which is why it is the one entry here with no
 * fallback. Chromium exposes it whether or not it can be used and refuses at CALL time in two cases a
 * property probe cannot see: a cross origin ancestor frame ("Cross origin sub frames aren't allowed
 * to show a file picker") and no transient activation.
 *
 * ## The picks
 *
 * READING ALWAYS WORKS, and always answers handles. `showOpenFilePicker` and `showDirectoryPicker`
 * open the platform's picker where there is one and hand back its handles untouched; where there is
 * none they open an `<input type="file">` and wrap what comes back in the same shape. One call, one
 * return type, no branch in the caller.
 *
 * WRITING IS REFUSED RATHER THAN FAKED. `showSaveFilePicker` has no fallback, `showDirectoryPicker`
 * refuses `mode: 'readwrite'` where it has no native picker, and a wrapped handle's
 * `createWritable()` throws. There is no way to write to a chosen location without the platform's
 * picker, and a download that appeared in someone's downloads folder instead would be a different
 * thing wearing the same name.
 *
 * REFUSALS HAPPEN BEFORE THE GESTURE IS SPENT, and are named so a caller can tell them from a
 * cancel. A caller with a fallback chain has one transient activation, and a picker that rejects at
 * call time has already consumed part of it, so the fallback reached for next can fail too.
 * `NotAllowedError` for every refusal and never `AbortError`, because `AbortError` is what the
 * platform throws when the PERSON cancels: a caller that cannot tell those apart reports a failure
 * for something somebody chose to do.
 *
 * A SECOND CALL BESIDE AN OPEN PICKER CHOSE NOTHING, so it is answered as a cancel. The specification
 * lets it wait for the first one. Chromium refuses it with a `NotAllowedError` ("File picker already
 * active."), measured 2026-12-26 with Chromium 160 on Linux and Windows 11: a double click on a button
 * is enough, and Windows can take seconds to show its first picker.
 *
 * A PICKED FILE IS OPENED ANEW EACH TIME ON WEBKIT, also one in a picked folder, as the platform's handles
 * do. So a film that is still being downloaded can be read on. There and on Chromium the `File` of an
 * input cannot be read any more once its file has changed on the disk: `NotFoundError` on WebKit 26.5 and
 * Safari 27.2, `NotReadableError` on Chromium 151. Firefox 153 reads on, but `size` and `slice()` end where
 * the file ended when it was picked (2026-12-26). Of the three only WebKit fills the input's
 * `webkitEntries` after a pick, and the `file()` of an entry gives a `File` of what is there now. Chromium
 * gets here only in a frame of another origin, and has no way to it. An iPhone hands over a copy, which
 * stays as it was (iOS 26.5 and 27.2).
 *
 * A WRAPPED HANDLE CANNOT BE PERSISTED, AND SAYS SO LOUDLY. This is the one difference that cannot be
 * absorbed, so what is picked is how it FAILS. A native handle survives `structuredClone` and comes
 * back out of IndexedDB still usable, which is the whole reason handles are worth having; a wrapper
 * around a `File` cannot, because the thing it refers to is a snapshot rather than an entry on a
 * disk. Left as an ordinary object it would clone SUCCESSFULLY and come back with its prototype gone
 * and every method with it, so the app would store it, reload, and fail somewhere else entirely with
 * nothing pointing back here. Measured on all three engines above, both halves of that.
 *
 * So every wrapped handle carries its methods as OWN properties, which makes `structuredClone` and
 * `IDBObjectStore.put` throw `DataCloneError` at the moment of the mistake. `await set(key, handle)`
 * rejecting where the browser cannot remember it is the honest shape, and it is one `.catch` at the
 * one place that cares rather than a capability probe at every call site.
 *
 * WHAT IS NOT ABSORBED, deliberately:
 *
 *  - the fallback chain for saving. An anchor download, a service worker sink, or holding bytes in
 *    memory are not platform names, and choosing between them is a product decision about what a page
 *    does when it cannot save.
 *  - `queryPermission` and `requestPermission` on a handle. They are Chromium's alone, absent from
 *    Firefox even on its own native handles.
 *  - re-opening. Nothing here makes a snapshot durable. An app that needs the bytes after a reload
 *    has to copy them somewhere it owns, which spends the origin's quota and is therefore its
 *    decision to make rather than this package's to make silently.
 */

type FilePickerAcceptType = { description?: string, accept: Record<string, string[]> }

type SaveFilePickerOptions = {
  suggestedName?: string
  types?: FilePickerAcceptType[]
  excludeAcceptAllOption?: boolean
  id?: string
  startIn?: unknown
}

type OpenFilePickerOptions = {
  multiple?: boolean
  types?: FilePickerAcceptType[]
  excludeAcceptAllOption?: boolean
  id?: string
  startIn?: unknown
}

type DirectoryPickerOptions = {
  id?: string
  mode?: 'read' | 'readwrite'
  startIn?: unknown
}

type SaveFilePicker = (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandle>
type OpenFilePicker = (options?: OpenFilePickerOptions) => Promise<FileSystemFileHandle[]>
type DirectoryPicker = (options?: DirectoryPickerOptions) => Promise<FileSystemDirectoryHandle>

const NO_SAVE_PICKER = 'this browser has no file save picker'
const NO_FRAMED_PICKER = 'a cross origin frame cannot show a file save picker'
const NO_DOCUMENT = 'there is no document here to open a file picker from'
const NO_WRITE = 'this file was opened from a picker that cannot write, so there is nothing to write to'
const NO_WRITE_FOLDER = 'this browser cannot grant write access to a chosen folder'

const refuse = (message: string) => new DOMException(message, 'NotAllowedError')

/** What the platform's picker answers, but for a call beside an open one. */
const pickedBy = <T>(picker: Promise<T>): Promise<T> => picker.catch((error: unknown) => {
  throw error instanceof DOMException && error.message.endsWith('File picker already active.')
    ? new DOMException('another file picker is open', 'AbortError')
    : error
})

/**
 * Whether this document is framed by another origin.
 *
 * Chromium exposes the pickers either way and refuses them at call time, so a property probe says
 * nothing. A same origin ancestor answers `location.origin`; a cross origin one throws, and so does
 * an opaque origin, which is the case a sandboxed frame presents.
 */
const framedByAnotherOrigin = (): boolean => {
  if (typeof window === 'undefined') return false
  const top = window.top
  if (!top || top === window.self) return false
  try {
    void top.location.origin
    return false
  } catch {
    return true
  }
}

/**
 * The `accept` attribute for an `<input>`, from the picker's own `types`.
 *
 * Both halves of each entry go in. The attribute takes MIME types and extensions in one comma
 * separated list, and an engine that does not recognise one of them ignores that one rather than the
 * whole attribute, so listing both is strictly better than choosing. `*` patterns are dropped: they
 * are what `excludeAcceptAllOption: false` already means, and an `accept` of `*` filters nothing
 * while making the dialog claim it does.
 *
 * Nothing goes in on an iPhone or iPad. As soon as iOS knows one entry of the list, it greys out
 * every file whose kind it does not know, the listed ones too, and its picker cannot be switched to
 * all files (iOS 26.5, 2026-12-23: with `text/plain,.srt,.vtt,.ass` neither an .srt nor an .ass can
 * be chosen).
 */
const acceptFrom = (types?: FilePickerAcceptType[]): string => {
  const { vendor, maxTouchPoints = 0 } = (globalThis.navigator ?? {}) as Partial<Navigator>
  // a Mac has the same vendor and no touch points
  if (vendor === 'Apple Computer, Inc.' && maxTouchPoints > 0) return ''
  const out = new Set<string>()
  for (const type of types ?? []) {
    for (const [mime, extensions] of Object.entries(type.accept ?? {})) {
      if (mime && !mime.includes('*')) out.add(mime)
      for (const extension of extensions) out.add(extension)
    }
  }
  return [...out].join(',')
}

/** A picked file, with the entry that opens it anew where the engine has one. */
type Picked = [file: File, entry?: FileSystemEntry]

/**
 * One pick through a detached `<input type="file">`, resolving the files or rejecting like a cancel.
 *
 * The `cancel` event is what makes this a promise that always settles, and it is why this fallback is
 * worth having at all rather than being a hazard: measured present on all three engines above. An
 * engine without it would leave a picker that was dismissed pending forever, which is worse than not
 * offering one.
 *
 * NEEDS THE CALLER'S TRANSIENT ACTIVATION, exactly as the platform picker does. `click()` on a file
 * input opens nothing without a gesture, so this has to be reached synchronously from the handler,
 * and an `await` before it loses that. The same rule the native picker has, for the same reason.
 *
 * The input is attached and removed rather than left detached: a detached input's `click()` is
 * ignored by some engines, and leaving it in the document would leave one element per pick behind.
 */
const pickThroughInput = (setup: (input: HTMLInputElement) => void): Promise<Picked[]> => {
  const document = globalThis.document
  if (!document?.body) return Promise.reject(refuse(NO_DOCUMENT))
  return new Promise<Picked[]>((resolve, reject) => {
    const input = document.createElement('input')
    input.type = 'file'
    // out of layout and out of the accessibility tree: it is a mechanism, never something to look at
    input.style.display = 'none'
    input.setAttribute('aria-hidden', 'true')
    setup(input)
    const settle = (finish: () => void) => {
      input.remove()
      finish()
    }
    input.addEventListener('change', () => settle(() => {
      // WebKit lists no entries while the input takes folders, and keeps its first answer
      input.webkitdirectory = false
      const { files, webkitEntries } = input
      resolve(Array.from(files ?? [], (file, index) => [file, webkitEntries?.[index]]))
    }), { once: true })
    input.addEventListener(
      'cancel',
      // the platform's own name for "the person closed it", so a caller's cancel check keeps working
      () => settle(() => reject(new DOMException('the file picker was closed', 'AbortError'))),
      { once: true },
    )
    document.body.append(input)
    input.click()
  })
}

/**
 * The tree a pick is wrapped around, built once and shared by every handle that describes it.
 *
 * A node rather than a handle so `isSameEntry` can be identity on the node: two `getFileHandle` calls
 * for the same name answer the same object, which is what the platform's own handles do and what
 * anything holding a set of them expects.
 */
type FileNode = { kind: 'file', name: string, read: () => Promise<File> }
type DirectoryNode = { kind: 'directory', name: string, children: Map<string, Node> }
type Node = FileNode | DirectoryNode

const handles = new WeakMap<Node, FileSystemFileHandle | FileSystemDirectoryHandle>()

const opened = (entry: FileSystemEntry): Promise<File> =>
  new Promise((done, fail) => (entry as FileSystemFileEntry).file(done, fail))

/** A picked or dropped file, opened anew each time where it has an entry with a file behind it. */
const fileNode = (file: File, entry?: FileSystemEntry | null): FileNode => ({
  kind: 'file',
  name: file.name,
  read: async () => entry ? opened(entry).catch(() => file) : file,
})

/**
 * Entries in a fixed order, which the platform does not promise and the engines do not agree on.
 *
 * Measured above: the same tree comes out of `<input webkitdirectory>` in one order on Chromium and
 * the opposite on Firefox and WebKit. Sorted by code unit rather than `localeCompare`, because a
 * locale sensitive sort is one more thing that differs between two machines running the same code.
 */
const ordered = (children: Map<string, Node>): [string, Node][] =>
  [...children].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))

const fileHandleFor = (node: FileNode): FileSystemFileHandle => {
  /*
   * EVERY METHOD IS AN OWN PROPERTY, and that is load bearing rather than a style.
   *
   * It is what makes `structuredClone` and an IndexedDB `put` throw `DataCloneError` on this object.
   * With the methods on a prototype the clone SUCCEEDS and yields a lifeless copy, so an app would
   * store this, reload, and fail later somewhere with no connection to the pick. Measured on
   * Chromium, Firefox and WebKit: own properties refuse, a prototype does not.
   */
  const handle = {
    kind: 'file' as const,
    name: node.name,
    /**
     * A fresh `File` every time on WebKit, as from the platform, and elsewhere the one that was picked.
     *
     * That one is a snapshot: its `size` and `lastModified` never move, so a staleness check across it can
     * never fire. What a `File` does do on Chromium and WebKit is throw on READ once the file underneath has
     * changed, so a pass over the bytes of one `File` refuses to produce a mixture of two versions; it just
     * reports it as a failed read rather than a changed file.
     */
    getFile: node.read,
    createWritable: async (): Promise<never> => { throw refuse(NO_WRITE) },
    isSameEntry: async (other: unknown): Promise<boolean> => other === handles.get(node),
  }
  return handle as unknown as FileSystemFileHandle
}

const directoryHandleFor = (node: DirectoryNode): FileSystemDirectoryHandle => {
  const child = (name: string): Node | undefined => node.children.get(name)

  const entries = async function * (): AsyncGenerator<[string, FileSystemFileHandle | FileSystemDirectoryHandle]> {
    for (const [name, entry] of ordered(node.children)) yield [name, handleFor(entry)]
  }

  const handle = {
    kind: 'directory' as const,
    name: node.name,
    entries,
    keys: async function * (): AsyncGenerator<string> {
      for (const [name] of ordered(node.children)) yield name
    },
    values: async function * (): AsyncGenerator<FileSystemFileHandle | FileSystemDirectoryHandle> {
      for (const [, entry] of ordered(node.children)) yield handleFor(entry)
    },
    [Symbol.asyncIterator]: entries,
    getFileHandle: async (name: string, options?: { create?: boolean }): Promise<FileSystemFileHandle> => {
      // `create` is a write, and there is nothing here to write to
      if (options?.create) throw refuse(NO_WRITE)
      const found = child(name)
      if (!found) throw new DOMException(`there is no ${name} here`, 'NotFoundError')
      if (found.kind !== 'file') throw new DOMException(`${name} is a directory`, 'TypeMismatchError')
      return handleFor(found) as FileSystemFileHandle
    },
    getDirectoryHandle: async (name: string, options?: { create?: boolean }): Promise<FileSystemDirectoryHandle> => {
      if (options?.create) throw refuse(NO_WRITE)
      const found = child(name)
      if (!found) throw new DOMException(`there is no ${name} here`, 'NotFoundError')
      if (found.kind !== 'directory') throw new DOMException(`${name} is a file`, 'TypeMismatchError')
      return handleFor(found) as FileSystemDirectoryHandle
    },
    removeEntry: async (): Promise<never> => { throw refuse(NO_WRITE) },
    /** The path from here down to a handle in this tree, or null where it is not in it. */
    resolve: async (descendant: unknown): Promise<string[] | null> => {
      const search = (from: DirectoryNode, path: string[]): string[] | null => {
        for (const [name, entry] of from.children) {
          if (handles.get(entry) === descendant) return [...path, name]
          if (entry.kind === 'directory') {
            const deeper = search(entry, [...path, name])
            if (deeper) return deeper
          }
        }
        return null
      }
      return handles.get(node) === descendant ? [] : search(node, [])
    },
    isSameEntry: async (other: unknown): Promise<boolean> => other === handles.get(node),
  }
  return handle as unknown as FileSystemDirectoryHandle
}

const handleFor = (node: Node): FileSystemFileHandle | FileSystemDirectoryHandle => {
  const made = handles.get(node)
  if (made) return made
  const fresh = node.kind === 'file' ? fileHandleFor(node) : directoryHandleFor(node)
  handles.set(node, fresh)
  return fresh
}

/**
 * The picked folder, rebuilt from the flat list an input hands over.
 *
 * `webkitRelativePath` is the whole tree already flattened: `Pack/Subs/E01.ass` for a folder called
 * `Pack`. The first segment is the folder's own name, so it becomes the root's name and is dropped
 * from every path under it, which is what makes this the same shape `showDirectoryPicker` returns.
 *
 * AN EMPTY FOLDER LOSES ITS NAME, and nothing can be done about that. The name is only ever learned
 * from a file's path, so a folder with nothing in it comes back named `''`. It is a real pick rather
 * than a cancel, since `change` fired, and reporting it as an empty directory is the closest true
 * answer available.
 *
 * A name used twice, once as a file and once as a folder, resolves to the folder, because a path
 * continuing through it proves it is one. Two files with the same path keep the last, which is what
 * a map does and what re-picking the same tree would do anyway.
 */
const treeFrom = (picked: Picked[]): DirectoryNode => {
  const root: DirectoryNode = { kind: 'directory', name: '', children: new Map() }
  for (const [file, entry] of picked) {
    const relative = file.webkitRelativePath || file.name
    const segments = relative.split('/').filter(Boolean)
    if (!segments.length) continue
    const rooted = Boolean(file.webkitRelativePath) && segments.length > 1
    if (rooted && !root.name) root.name = segments[0]!
    const path = rooted ? segments.slice(1) : segments
    let level = root.children
    for (const name of path.slice(0, -1)) {
      const existing = level.get(name)
      const directory: DirectoryNode = existing?.kind === 'directory'
        ? existing
        : { kind: 'directory', name, children: new Map() }
      if (existing !== directory) level.set(name, directory)
      level = directory.children
    }
    level.set(path[path.length - 1]!, fileNode(file, entry))
  }
  return root
}

/**
 * Same name and signature, refusing before the gesture is spent and never faking a save.
 *
 * The one picker with no fallback. Writing to a location somebody chose needs the platform's picker,
 * and what an app does instead is a product decision rather than a shim: see the header.
 */
export const showSaveFilePicker: SaveFilePicker = async (options) => {
  const picker = (globalThis as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker
  if (!picker) throw refuse(NO_SAVE_PICKER)
  if (framedByAnotherOrigin()) throw refuse(NO_FRAMED_PICKER)
  return pickedBy(picker(options))
}

/**
 * Same name and signature, answering file handles on every engine.
 *
 * The native picker is preferred wherever it can actually be shown, and its handles come back
 * UNTOUCHED: they are structured cloneable, they can be re-granted after a reload, and wrapping them
 * would take exactly that away. A cross origin frame is skipped rather than tried, since the platform
 * refuses there and refusing costs part of the click the fallback still needs.
 */
export const showOpenFilePicker: OpenFilePicker = async (options = {}) => {
  const picker = (globalThis as { showOpenFilePicker?: OpenFilePicker }).showOpenFilePicker
  if (picker && !framedByAnotherOrigin()) return pickedBy(picker(options))
  const accept = acceptFrom(options.types)
  const picked = await pickThroughInput((input) => {
    input.multiple = options.multiple === true
    if (accept) input.accept = accept
  })
  return picked.map(([file, entry]) => handleFor(fileNode(file, entry)) as FileSystemFileHandle)
}

/**
 * Same name and signature, answering a directory handle wherever reading one is possible.
 *
 * `mode: 'readwrite'` is refused where there is no native picker, and that refusal is the honest
 * answer rather than a gap: an `<input>` hands over copies of bytes and there is no route from one
 * back to the folder it came from. Refusing at the ask beats handing back a handle whose every write
 * fails later.
 */
export const showDirectoryPicker: DirectoryPicker = async (options = {}) => {
  const picker = (globalThis as { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker
  if (picker && !framedByAnotherOrigin()) return pickedBy(picker(options))
  if (options.mode === 'readwrite') throw refuse(NO_WRITE_FOLDER)
  const picked = await pickThroughInput((input) => {
    input.webkitdirectory = true
    input.multiple = true
  })
  return handleFor(treeFrom(picked)) as FileSystemDirectoryHandle
}

/** A dropped entry with everything below it, by name. A file is only opened when it is asked for. */
const nodeFrom = async (entry: FileSystemEntry): Promise<Node> => {
  const { name } = entry
  if (entry.isFile) return { kind: 'file', name, read: () => opened(entry) }
  const children = new Map<string, Node>()
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  while (true) {
    // Chromium hands over 100 at a time, and none once it is through
    const entries = await new Promise<FileSystemEntry[]>((done, fail) => reader.readEntries(done, fail))
    if (!entries.length) return { kind: 'directory', name, children }
    const nodes = await Promise.all(entries.map((child) =>
      // one that cannot be read does not take the rest of the drop with it
      nodeFrom(child).catch((): Node => ({ kind: 'directory', name: child.name, children: new Map() }))))
    for (const node of nodes) children.set(node.name, node)
  }
}

/**
 * Same as `item.getAsFileSystemHandle()` on a `DataTransferItem`, with the item as the first
 * argument, answering a handle on every engine. From `@banou/ponyfill/file-system` only.
 *
 *     import { getAsFileSystemHandle } from '@banou/ponyfill/file-system'
 *     zone.ondrop = async (event) => {
 *       const handles = await Promise.all([...event.dataTransfer.items].map(getAsFileSystemHandle))
 *     }
 *
 * As with the platform's, every item has to be asked during the `drop` event, before anything is
 * awaited: the list is empty afterwards.
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-23, macOS, headless, Playwright's Chromium 151, Firefox 153 and WebKit 26.5:
 *
 * | | Chromium | Firefox | WebKit |
 * | --- | --- | --- | --- |
 * | `DataTransferItem.getAsFileSystemHandle` | present | ABSENT | ABSENT |
 * | `DataTransferItem.webkitGetAsEntry` | present | present | present |
 * | a `File` a script put on the transfer, which is on no disk | no handle | an entry | an entry whose `file()` fails |
 *
 * ## The pick
 *
 * The platform's handle wherever it gives one, untouched. Any other file or folder is wrapped like a
 * pick where there is no picker: it reads the same, and can be neither written nor stored. The names
 * in a folder are read before the promise resolves, a file when it is asked for. A folder further
 * down that cannot be read is empty, where the platform's handle rejects once it is listed. `null`
 * for what is neither, such as dragged text.
 */
export const getAsFileSystemHandle = async (item: DataTransferItem): Promise<FileSystemHandle | null> => {
  const native = (item as { getAsFileSystemHandle?: () => Promise<FileSystemHandle | null> }).getAsFileSystemHandle?.()
  const entry = item.webkitGetAsEntry()
  const file = item.getAsFile()
  try {
    const handle = await native
    if (handle) return handle
  } catch {}
  // only for a folder: WebKit has an entry for a file a script dropped, and no file behind it
  if (entry?.isDirectory) return handleFor(await nodeFrom(entry))
  return file && handleFor(fileNode(file, entry))
}

/**
 * Same as `directory.entries()` on a `FileSystemDirectoryHandle`, with the directory as the first argument, listing what
 * somebody put there and none of the files that Chromium writes beside one that is being saved. From
 * `@banou/ponyfill/file-system` only.
 *
 *     import { entries } from '@banou/ponyfill/file-system'
 *     for await (const [name, handle] of entries(await navigator.storage.getDirectory())) console.log(name, handle.kind)
 *
 * ## What was measured, on what, and when
 *
 * 2027-01-01, headless on Linux. Two tabs in processes of their own: one saves `note.json` in OPFS with `createWritable()`,
 * the other lists the folder. What lies there beside `note.json`:
 *
 * | | Chromium 151 | Firefox 153 |
 * | --- | --- | --- |
 * | while two saves of it are open | **`note.json.crswap`, `note.json.1.crswap`** | nothing |
 * | while it is saved without a pause, in 300 listings | **`note.json.crswap`, 221 times** | nothing |
 * | once the browser was killed during a save, and started again | **`note.json.crswap`** | nothing |
 *
 * It holds what was written so far, and goes as the save ends. In the specification (whatwg/fs `90a9c1f`) such a file is no
 * entry of the folder. Playwright's WebKit has no OPFS on Linux, so it was not measured.
 *
 * ## The pick
 *
 * No name that ends in `.crswap`, in any engine. What that loses: a file of your own with such a name, and what a killed
 * browser left behind, which still takes its room.
 */
export const entries = async function * (directory: FileSystemDirectoryHandle): AsyncGenerator<[string, FileSystemDirectoryHandle | FileSystemFileHandle]> {
  for await (const entry of directory.entries()) if (!entry[0].endsWith('.crswap')) yield entry
}

/**
 * The one member read by each wrapper. TypeScript's DOM lib declares `FileSystemSyncAccessHandle`
 * for workers only, and a one-method signature keeps a caller's own narrower declaration assignable.
 */
type SyncAccessHandle = { write(buffer: AllowSharedBufferSource, options?: { at?: number }): number }

type SyncTruncateHandle = { truncate(size: number): void }

/**
 * Same as `handle.write(buffer, options)` on a `FileSystemSyncAccessHandle`, with the handle as the
 * first argument, throwing `QuotaExceededError` on every engine when the quota refuses the write.
 * From `@banou/ponyfill/file-system` only.
 *
 *     import { write } from '@banou/ponyfill/file-system'
 *     write(handle, bytes, { at: offset })
 *
 * ## What was measured, on what, and when
 *
 * 2026-10-19, one machine, headless, a dedicated worker writing into OPFS: on Firefox inside a frame
 * held to its fixed 10 GiB group limit, on Chrome in a profile held to a 1 GiB tmpfs.
 *
 * | | Firefox 151, Firefox 157 | Chrome 155 |
 * | --- | --- | --- |
 * | a write with no room left for any of it | returns 0, throws nothing | throws `QuotaExceededError`, an instance of the platform's `QuotaExceededError`, and writes nothing |
 * | 200 MiB into about 75 MiB of room | returns 78,643,200, throws nothing | not measured |
 *
 * The specification (whatwg/fs `7df1158`, 2026-10-08) throws `QuotaExceededError` before writing
 * anything when the write would exceed the quota, and returns a short count only for a write that
 * failed part way for some other reason. So a caller that checks only for the throw, as code tested
 * on Chromium does, reads Firefox's refusal as success.
 *
 * ## The pick
 *
 * A short count throws `QuotaExceededError`, built from the platform's own `QuotaExceededError`
 * class where there is one, as Chrome's is. What it gives up: bytes a partial write put down stay
 * written and charged, and the specification's other short count is reported the same way, since
 * either way the write did not land.
 */
export const write = (handle: SyncAccessHandle, buffer: AllowSharedBufferSource, options?: { at?: number }): number => {
  const written = handle.write(buffer, options)
  if (written < buffer.byteLength) throw quotaExceeded(`the storage quota took ${written} of ${buffer.byteLength} bytes`)
  return written
}

/**
 * Same as `handle.truncate(size)` on a `FileSystemSyncAccessHandle`, with the handle as the first
 * argument, throwing `QuotaExceededError` on every engine when the file length does not fit in the
 * storage quota. From `@banou/ponyfill/file-system` only.
 *
 *     import { truncate } from '@banou/ponyfill/file-system'
 *     truncate(handle, bytes)
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-31, macOS, headless Playwright Firefox 159.0, a dedicated worker truncating an OPFS file in
 * a fresh persistent profile. Without a `persist()` grant the quota was 10,737,418,240 bytes; a
 * `persist()` grant on the page raised it to 247,166,183,424 bytes. A worker has no
 * `navigator.storage.persist()`.
 *
 * | | no `persist()` grant | `persist()` granted |
 * | --- | --- | --- |
 * | `truncate(1_048_576)` | returns, size 1,048,576 | returns, size 1,048,576 |
 * | `truncate(14_393_009_905)` | throws an XPCOM exception named `NS_ERROR_FILE_NO_DEVICE_SPACE`, empty `message`, result `0x80520010`, neither an `Error` nor a `DOMException` | returns, size 14,393,009,905 |
 *
 * The large length is sparse: storage usage stayed 491,520 bytes. The quota refusal is an XPCOM
 * exception rather than a `DOMException`, so a caller that catches `QuotaExceededError` treats it as
 * an unexpected failure.
 *
 * ## The pick
 *
 * Only `NS_ERROR_FILE_NO_DEVICE_SPACE` throws `QuotaExceededError`, built from the platform's own
 * `QuotaExceededError` class where there is one, as `write` does. Every other error passes through
 * untouched. `truncate` sets a file's length and does not replace `write`, whose short count handling
 * stays separate.
 */
export const truncate = (handle: SyncTruncateHandle, size: number): void => {
  try {
    handle.truncate(size)
  } catch (error) {
    if (!isFirefoxRefusal(error)) throw error
    throw quotaExceeded(`the storage quota refused ${size} bytes`)
  }
}

type SyncAccessOptions = { mode?: 'readwrite' | 'read-only' | 'readwrite-unsafe' }

/** The one member called, so a `FileSystemFileHandle` and a test's stand-in both fit. */
type SyncAccessSource<Handle> = { createSyncAccessHandle(options?: SyncAccessOptions): Promise<Handle> }

/**
 * Same as `file.createSyncAccessHandle(options)` on a `FileSystemFileHandle`, with the file handle as
 * the first argument, and a promise that settles on every engine. From `@banou/ponyfill/file-system`
 * only.
 *
 *     import { createSyncAccessHandle } from '@banou/ponyfill/file-system'
 *     const access = await createSyncAccessHandle(await dir.getFileHandle(name, { create: true }))
 *
 * ## What was measured, on what, and when
 *
 * 2026-11-14, one machine, a dedicated worker asking for sync access handles in OPFS, a collection
 * forced between the ask and its answer:
 *
 * | | Chrome 156.0.8078.47, new headless mode | chrome-headless-shell 156 |
 * | --- | --- | --- |
 * | the file handle referenced by nothing but the call | 182 of 200 asks never settled | 0 of 50 |
 * | the file handle held in a variable | 0 of 100 | not measured |
 * | the ask followed by `.finally(() => file)` | 0 of 100 | not measured |
 *
 * An ask that never settles neither resolves nor rejects, takes no lock (a second ask on the same
 * file answered in 1 to 2 ms), and reports nothing. In a torrent client writing through such handles,
 * 8 of 49 downloads on a local swarm stopped one piece short for good, and 0 of 43 with the reference
 * kept.
 *
 * Chromium binds the file handle WEAKLY into the storage access check that runs first
 * (`file_system_file_handle.cc`, `WrapWeakPersistent(this)`), and strongly only into the stage after
 * it. A handle collected while that check is under way takes the answer with it. The headless shell
 * answers the check synchronously in a worker, so it has no such window. Firefox and WebKit were not
 * measured.
 *
 * What makes it easy to hit: V8 keeps a named `const` alive across an `await` and drops a temporary,
 * and a minifier turns the first into the second. `const file = await dir.getFileHandle(name)` then
 * `await file.createSyncAccessHandle()` ships as
 * `await (await dir.getFileHandle(name)).createSyncAccessHandle()`.
 *
 * ## The pick
 *
 * The promise's own reaction holds the file handle until the ask settles. Nothing else changes: the
 * handle answered, the errors thrown and the lock taken are the platform's.
 */
export const createSyncAccessHandle = <Handle>(file: SyncAccessSource<Handle>, options?: SyncAccessOptions): Promise<Handle> =>
  file.createSyncAccessHandle(options).finally(() => file)

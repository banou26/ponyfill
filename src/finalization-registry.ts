type Cell<T> = { target: WeakRef<WeakKey>, held: T }
type Cells<T> = { all: Set<Cell<T>>, native: globalThis.FinalizationRegistry<Cell<T>> }

const Native = globalThis.FinalizationRegistry

// those of every registry that the app still has
const everyone = new Set<WeakRef<Cells<unknown>>>()
let away = false

const each = (turn: (cell: Cell<unknown>, cells: Cells<unknown>) => void): void => {
  for (const ref of everyone) {
    const cells = ref.deref()
    if (cells === undefined) everyone.delete(ref)
    else for (const cell of cells.all) turn(cell, cells)
  }
}

const watch = <T>(cell: Cell<T>, { native }: Cells<T>): void => {
  // a target that went while the page was away has its turn as if it went now
  if (!away) native.register(cell.target.deref() ?? {}, cell, cell)
}

class Registry<T> implements globalThis.FinalizationRegistry<T> {
  readonly [Symbol.toStringTag] = 'FinalizationRegistry'
  readonly #cells: Cells<T>
  readonly #tokens = new WeakMap<WeakKey, Set<Cell<T>>>()

  constructor (callback: (held: T) => void) {
    const all = new Set<Cell<T>>()
    this.#cells = { all, native: new Native(cell => { all.delete(cell); callback(cell.held) }) }
    everyone.add(new WeakRef(this.#cells as Cells<unknown>))
  }

  register (target: WeakKey, held: T, token?: WeakKey): void {
    if (target === held) throw new TypeError('FinalizationRegistry.register: the target is what is held for it')
    const cell = { target: new WeakRef(target), held }
    if (token !== undefined) this.#tokens.set(token, (this.#tokens.get(token) ?? new Set()).add(cell))
    this.#cells.all.add(cell)
    watch(cell, this.#cells)
  }

  unregister (token: WeakKey): boolean {
    // never there, but refused like any other that is no object
    let found = this.#cells.native.unregister(token)
    for (const cell of this.#tokens.get(token) ?? []) {
      this.#cells.native.unregister(cell)
      found = this.#cells.all.delete(cell) || found
    }
    this.#tokens.delete(token)
    return found
  }
}

const inPage = Native !== undefined && 'onpagehide' in globalThis

if (inPage) {
  addEventListener('pagehide', ({ persisted }) => {
    if (!persisted) return
    away = true
    each((cell, { native }) => { native.unregister(cell) })
  })
  addEventListener('pageshow', () => {
    // a script can send this to a page that never went, whose targets are all watched
    if (!away) return
    away = false
    each(watch)
  })
}

/**
 * `FinalizationRegistry` whose callbacks wait while the browser keeps the page for Back, so that Back brings it as it was left.
 * Exported from the root or from `@banou/ponyfill/finalization-registry`.
 *
 * ## What was measured, on what, and when
 *
 * 2027-01-01, headless on Linux, Chrome 158. A page registers 100 objects that nothing holds, goes to another page and back,
 * and the garbage is collected in between. How often of 10 Back brought it out of the store:
 *
 * | the registry | |
 * | --- | --- |
 * | none | 10 |
 * | the platform's own | **0** |
 * | this one | 10 |
 *
 * Chromium throws a stored page out as soon as script would run in it, and the callback of a registry is script, also one
 * that does nothing. Back then loads the page anew, and what was on it is gone. The DevTools protocol names the reason
 * `JavaScriptExecution`, and nothing says whose script it was. No test has to force the collection where a page leaves much
 * behind: an app with a website in its frame, whose library cleans up after each call, was thrown out 10 of 10 times on
 * Chromium 151, and came back 12 of 12 with this registry in that library.
 *
 * ## The pick
 *
 * As the page goes away, its targets are taken out of the platform's registry, and they are put back as it is shown again.
 * The callback of one that went meanwhile runs after the next collection. In a worker and in Node.js this is the platform's
 * own.
 *
 * WHAT IT DOES NOT PROMISE: that Back keeps the page. Every registry on it has to be one of these, those of its libraries too,
 * and a browser has other reasons. Firefox and Safari were not measured, since Playwright's keep no page for Back.
 */
export type FinalizationRegistry<T> = globalThis.FinalizationRegistry<T>
export const FinalizationRegistry: FinalizationRegistryConstructor = inPage ? Registry : Native

type Native = typeof globalThis.AbortSignal

// a worker has no `vendor`, and there only WebKit says AppleWebKit without Chrome
const isWebKit = (): boolean => {
  const { vendor, userAgent = '' } = (globalThis.navigator ?? {}) as Partial<Navigator>
  return vendor === undefined
    ? userAgent.includes('AppleWebKit/') && !userAgent.includes('Chrome/')
    : vendor === 'Apple Computer, Inc.'
}

const any = (signals: Iterable<AbortSignal>): AbortSignal => {
  const joined = globalThis.AbortSignal.any(Array.from(signals))
  if (isWebKit()) joined.addEventListener('abort', () => {}, { once: true })
  return joined
}

/**
 * `AbortSignal`, the platform's class under the platform's name, with an `any()` whose signal reaches
 * a download in every browser. Exported from the root or from `@banou/ponyfill/abort-signal`.
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-23, one Mac, headless and muted: a `fetch()` whose body still runs, started by a function that
 * has handed the response on, so that nothing holds its signal any more. After a garbage collection:
 *
 * | the signal | Chromium 145 | Firefox 146 | WebKit 26.0 (Playwright) | WebKit of Safari 27.2 |
 * | --- | --- | --- | --- | --- |
 * | a controller's own, or `AbortSignal.timeout()` | stops it | stops it | stops it | stops it |
 * | `any()` of a controller's signal | stops it | stops it | **goes on** | **goes on** |
 * | `any()` with a timeout | stops it | stops it | **goes on** | **goes on** |
 * | `any()`, and something holds or listens to it | stops it | stops it | stops it | stops it |
 *
 * A dedicated worker in WebKit 26.0 is the same. On Safari 27.2 nothing was forced: a page that makes
 * objects for 7 seconds is enough. DOM keeps a dependent signal while its sources can abort and it has a
 * listener or an abort algorithm, and a fetch adds one of those. WebKit seems to count the listeners only.
 *
 * ## The pick
 *
 * In WebKit `any()` adds a listener that does nothing, which keeps the signal for as long as one of its
 * sources can abort. That is also the cost: joined with a signal that lives as long as the page and never
 * aborts, each one stays (2,000 of 2,000, where none did without the listener). A timeout among the sources
 * ends that. So everywhere else `any()` is the platform's own.
 */
export type AbortSignal = globalThis.AbortSignal
export const AbortSignal: Native = new Proxy(globalThis.AbortSignal, {
  get: (native, name) => name === 'any' ? any : Reflect.get(native, name),
})

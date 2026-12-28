/**
 * `WebTransportDatagramDuplexStream.createWritable()`, as a function of the duplex, on every engine.
 *
 *     import { createWritable } from '@banou/ponyfill/webtransport'
 *     const writer = createWritable(webtransport.datagrams).getWriter()
 *
 * ## What was measured, on what, and when
 *
 * 2026-10-10, one machine, headless: the duplex prototype read in a page, a dedicated worker and a
 * shared worker, then a real `new WebTransport(url).datagrams` asked for a writer both ways.
 *
 * | | Chromium 149, Chrome 153 | Firefox 151 | Firefox 157 | WebKit 26.0 (Playwright) |
 * | --- | --- | --- | --- | --- |
 * | `createWritable()` | absent | absent | present | present |
 * | `writable` | present | present | present | ABSENT, so `writable.getWriter()` throws `TypeError` |
 *
 * The same day, a real webvpn relay counted the datagrams each engine sent through both calls, in a
 * page and in both workers: 3 of 3 every time on Chromium 149, Chrome 153, Firefox 151 and Firefox
 * 157. Playwright's WebKit never opened a QUIC session to it on either call, so on WebKit the shape
 * is measured and the traffic is not, and Safari itself was not run. MDN's compat data
 * (mdn/browser-compat-data `87af662`, 2026-08-26) agrees with the table: `createWritable` from
 * Firefox 155 and Safari 26.4, `writable` never in Safari.
 *
 * ## The divergence
 *
 * The specification replaced the one `writable` with `createWritable(options)`, which hands out a new
 * writable on every call, each with its own `sendGroup` and `sendOrder`. Chrome has only the old
 * member, Safari only the new one, and TypeScript's DOM types still declare only `writable`, so the
 * old call compiles everywhere and throws on Safari.
 *
 * ## The pick
 *
 * The native `createWritable` wherever it exists, and the duplex's `writable` otherwise. The fallback
 * cannot do two things the native method does, and both refuse with `NotSupportedError` at the call
 * rather than misbehave later: a second writable from the same duplex (there is only one stream, so
 * two callers would share it and closing either would close both), and a `sendGroup` or non-zero
 * `sendOrder` (that stream has no priority of its own).
 *
 * Firefox 155 and later have both members, so they take the native method and get a stream of their
 * own rather than the shared `writable`. On Firefox 157 a 2000 datagram burst from a shared worker
 * showed no loss against `writable` in one run (1995 against 1970; Firefox 151 gave 1972 and 2000 on
 * the same `writable` path).
 *
 * Two differences the fallback cannot refuse at the call. On a transport that is already closed or
 * failed it returns the `writable` as it is, where the native method throws `InvalidStateError`: the
 * duplex alone cannot see the transport's state. And the stream it returns has no `sendGroup` or
 * `sendOrder` attribute to set later, which the return type does not declare either.
 */

/** The platform's `WebTransportSendOptions`. TypeScript's DOM types still lack `sendGroup`. */
export type WebTransportSendOptions = { sendGroup?: object | null, sendOrder?: number }

/**
 * The two members read, both optional because no engine is certain to have either. `createWritable`
 * is a method signature on purpose: a property of function type has its parameter checked
 * contravariantly, so a DOM lib declaring the spec's `WebTransportSendGroup` would fail every call
 * with TS2345.
 */
type DatagramDuplex = {
  readonly writable?: WritableStream<Uint8Array>
  createWritable?(options?: WebTransportSendOptions): WritableStream<Uint8Array>
}

const handedOut = new WeakSet<object>()

const refuse = (message: string) => new DOMException(message, 'NotSupportedError')

/** Same as `datagrams.createWritable(options)`, with the duplex as the first argument. */
export const createWritable = (datagrams: DatagramDuplex, options?: WebTransportSendOptions): WritableStream<Uint8Array> => {
  if (typeof datagrams.createWritable === 'function') return datagrams.createWritable(options)
  if (options?.sendGroup != null || (options?.sendOrder ?? 0) !== 0) {
    throw refuse('this browser cannot give a datagram writable its own send group or send order')
  }
  const { writable } = datagrams
  if (!writable) throw refuse('this browser has no way to write datagrams')
  if (handedOut.has(datagrams)) throw refuse('this browser has one datagram writable per session, and it is already in use')
  handedOut.add(datagrams)
  return writable
}

/**
 * The two names of one setting, each optional since an engine may have either. TypeScript 7.0.2's
 * DOM types declare only `outgoingHighWaterMark`.
 */
type BufferedDuplex = { outgoingMaxBufferedDatagrams?: number, outgoingHighWaterMark?: number }

/**
 * Same as `datagrams.outgoingMaxBufferedDatagrams = value`, on every engine.
 *
 *     setOutgoingMaxBufferedDatagrams(webtransport.datagrams, 256)
 *
 * The spec renamed `outgoingHighWaterMark` to `outgoingMaxBufferedDatagrams` (w3c/webtransport
 * `5e10b91e`, 2026-02-25): how many datagrams may wait in the sink before a write stops resolving at
 * once. Measured 2026-10-11, one machine, headless, in a page and a shared worker: 2,000 datagrams
 * of 1,009 bytes from a `createWritable` writer, each write awaited, counted at a local webvpn relay.
 * "Busy" adds a chain of 1 ms tasks on the same event loop.
 *
 * | | Chromium 149 | Chrome 153 | Firefox 151, 157 | WebKit (Playwright build 2311) |
 * | --- | --- | --- | --- | --- |
 * | `outgoingHighWaterMark` | 1 | 1, one field with the new name | 5 | 1 |
 * | `outgoingMaxBufferedDatagrams` | absent | 1 | absent | absent |
 * | busy, 2,000 writes at the default / at 256 | 2.0 s / 32 to 39 ms | 2.0 s / 36 to 40 ms | 2.0 s at both | first write pending after 2 s at both |
 *
 * Chrome 153 files a deprecation report (`WebTransportDatagramDuplexStreamOutgoingHighWaterMark`)
 * for the old name and none for the new. Firefox never passes the value to its sink, and Safari
 * 26.4's network process ignores it (`FIXME: Use this value.`). WebKit main renamed it (`2db431710a`,
 * 2026-07-20) and acts on the new name only (`fc590f3281`, 2026-07-28), read in source and not run;
 * mdn/browser-compat-data has the new name from Chrome 151 and Safari Technology Preview, which
 * removed the old one.
 *
 * So the new name wherever the duplex has it, and the old one otherwise, never both: on Chrome 153
 * they are one field and the old one files the report. The check is `in`, which calls no getter. A
 * duplex with neither is refused with `NotSupportedError`, since the write would only add a plain
 * property and change nothing.
 *
 * Through this function, the same day: the busy run took 34 to 41 ms on Chromium 149 and Chrome 153,
 * with 2,000 of 2,000 arrived, Firefox 151 and 157 were unchanged, and Chrome 153 filed no report
 * where a direct write of the old name did.
 */
export const setOutgoingMaxBufferedDatagrams = (datagrams: BufferedDuplex, value: number): void => {
  if ('outgoingMaxBufferedDatagrams' in datagrams) datagrams.outgoingMaxBufferedDatagrams = value
  else if ('outgoingHighWaterMark' in datagrams) datagrams.outgoingHighWaterMark = value
  else throw refuse('this browser has no limit to set on its outgoing datagram queue')
}

/**
 * Same as `reader.cancel(reason)` for a stream of a WebTransport session, on every engine: the rest of the stream is
 * dropped, and the session gets the stream's place back.
 *
 *     await cancel(reader)
 *
 * A session holds only so many streams at once, 100 in Chromium and Firefox, and has room for the next once one is
 * over. Firefox forgets a cancelled stream at once (bug 1986138). An end of the server's that is on its way then is
 * never read, and the stream's place is gone until the session closes.
 *
 * Measured 2026-12-27, headless, through a local webvpn relay: 1,000 sockets, ten at a time, each cancelled as the
 * server's own end was on its way, then as many new ones as the session took.
 *
 * | | Firefox 157 | Chromium 156 | WebKit (macOS 27.2) |
 * | --- | --- | --- | --- |
 * | room for new streams after native cancels | 92 of 97 | none lost in 5,000 | none lost in 300 |
 * | after reads to the end | 97 of 97 | not run | none lost in 300 |
 *
 * Where the server's reset came just as the stream was cancelled it lost far more, up to 39 of 48 places in Firefox 151
 * and 158 (November 2026).
 *
 * So Firefox reads the stream to its end and drops what comes, and every other engine cancels. The promise then settles
 * only at that end, and the server is not told to stop: a caller that wants it to says so in its own protocol.
 *
 * Call it as soon as the rest of a stream is not wanted. Chromium (156 and 159, and the source of 162) keeps a stream
 * that the server resets until the session closes, about 5 KB of the page's memory each, and lets go of one that was
 * cancelled before the reset came: after 300 sockets it kept 300 streams or none. Nothing frees it afterwards.
 */
export const cancel = async (reader: ReadableStreamDefaultReader<Uint8Array>, reason?: unknown): Promise<void> => {
  if (!navigator.userAgent.includes('Firefox/')) return reader.cancel(reason)
  try {
    while (!(await reader.read()).done) { /* dropped */ }
  } catch { /* the server's reset is an end too */ }
}

/**
 * `transport.ready` of a new session, on every engine: a dial that the browser never sends is made again.
 *
 *     const transport = await ready(async () => {
 *       const transport = new WebTransport(url, { serverCertificateHashes })
 *       await transport.ready
 *       return transport
 *     }, (late) => late.close())
 *
 * Firefox now and then opens the connection and never sends the request for the session on it. `ready` then stays pending
 * for good, and the server never hears of a session.
 *
 * Measured 2026-12-28, Firefox 162.0.2 on Linux and a server on the same computer, read from the packets with the browser's
 * keys: 3 of 150 dials, each with the connection and the settings of both sides through within 2 ms. A dial that was heard was
 * answered in 5 to 111 ms, once in 1.6 s.
 *
 * So in Firefox a second dial begins beside the first after half a second, and a third after one. The first that comes to
 * something counts, a refusal too, and none begins after it. `drop` gets each one that comes through later. Firefox says
 * nothing of a closed port, so there it is for the caller to give up.
 *
 * Only for a server on the same computer or network, and never while Firefox may be asking the person for it: a further dial
 * puts a new question in the place of that one and has the first dial refused. A session then failed after 0.6 s where one dial
 * had waited (Firefox 162.0.2, 2026-12-28). Further away nothing was lost in 600 dials.
 *
 * Every other engine dials once. Chromium holds a dial back for 10 ms, doubled by each one of the page that failed in the last
 * five minutes, a minute at most, so more dials at a closed port keep the page out once it opens. Measured the same day in
 * Chromium 151 with a server that opened after 48 s: reached 2 s later, and with the further dials not within 200 s.
 */
export const ready = <T>(dial: () => Promise<T>, drop?: (late: T) => void): Promise<T> => {
  if (!navigator.userAgent.includes('Firefox/')) return dial()
  return new Promise((resolve, reject) => {
    let over = false
    const one = () => {
      if (over) return
      dial().then((found) => {
        if (over) drop?.(found)
        else resolve(found)
        over = true
      }, (error) => {
        over = true
        reject(error)
      })
    }
    one()
    setTimeout(one, 500)
    setTimeout(one, 1_000)
  })
}

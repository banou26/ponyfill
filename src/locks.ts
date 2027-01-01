/** Until what other tabs changed has come here, and what this one changed has gone to them: see `locks`. */
const handedOn = async (): Promise<void> => {
  if (/Firefox\//.test(navigator.userAgent)) {
    return new Promise(resolve => {
      const { port1, port2 } = new MessageChannel()
      port1.onmessage = () => { port1.close(); resolve() }
      port2.postMessage(0)
    })
  }
  await Promise.race([
    globalThis.caches?.has('').catch(() => false),
    new Promise(resolve => { setTimeout(resolve, 1_000) }),
  ])
}

function request<T>(name: string, callback: LockGrantedCallback<T>): Promise<Awaited<T>>
function request<T>(name: string, options: LockOptions, callback: LockGrantedCallback<T>): Promise<Awaited<T>>
function request<T>(name: string, ...rest: [LockGrantedCallback<T>] | [LockOptions, LockGrantedCallback<T>]): Promise<Awaited<T>> {
  const [options, callback] = rest.length === 1 ? [{}, rest[0]] : rest
  return navigator.locks.request(name, options, async lock => {
    await handedOn()
    try {
      return await callback(lock)
    } finally {
      await handedOn()
    }
  })
}

/**
 * `navigator.locks`, with the same two names, for tabs that take turns at a row of `localStorage`: the next one reads what
 * the one before it wrote.
 *
 *     import { locks } from '@banou/ponyfill'
 *     await locks.request('count', () => { localStorage.setItem('count', String(Number(localStorage.getItem('count')) + 1)) })
 *
 * ## What was measured, on what, and when
 *
 * 2027-01-01, headless on Linux. Two tabs in processes of their own add one to a row at the same moments, every 12 ms, each
 * in its turn. How many of 3,200 additions are gone, first with nothing else to do, then with busy tabs on a busy machine:
 *
 * | | Firefox 153 | WebKit 26.5 | Chromium 151 |
 * | --- | --- | --- | --- |
 * | `navigator.locks.request` | **41** and **258** | **201** and **415** | **243** and **270** |
 * | this one | 0 and 0 | 0 and 0 | **8** and **77** |
 *
 * Each process has a copy of `localStorage`, and a change comes to the others by a way of its own, which the lock can
 * overtake. The next tab then works on the old row and writes the change away. HTML promises nothing else: "authors are
 * encouraged to assume that there is no locking mechanism".
 *
 * Firefox sends a change off as the task that made it ends, and the lock that is let go in that task before it. In WebKit
 * one process hands the changes on and answers for the caches, one thing after the other. In Chromium none of eight things
 * that a page can ask or send waits for a change, from a write to IndexedDB to the answer of the other tab.
 *
 * ## The pick
 *
 * A turn lasts up to a millisecond longer: in Firefox it ends in a later task, elsewhere it begins and ends with a question
 * to the browser about its caches. Where that has no answer within a second, the turn goes on without one.
 *
 * WHAT IT DOES NOT PROMISE: that Chromium loses nothing. What must not be lost there belongs in IndexedDB, whose
 * transactions come one after the other. Two things closed it, 0 of 6,400 each, and cost too much to be done for everybody:
 * 10 ms of `setTimeout` in the turn, which are a second and more in a tab that nobody sees, and a frame of the page's own
 * that hears the `storage` event of a row written for it, before and after the work.
 *
 * To wait for `navigator.locks.query()` instead helps in Firefox as well, but in a frame on another website it rejects with
 * a `SecurityError`, and so does the turn once its work is done, 1,600 of 1,600.
 */
export const locks = {
  request,
  query: (): Promise<LockManagerSnapshot> => navigator.locks.query(),
}

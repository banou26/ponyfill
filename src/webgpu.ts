/** How many answers of a queue are awaited, and the timer of its next look. */
const waiting = new WeakMap<GPUQueue, { open: number, timer?: ReturnType<typeof setTimeout> }>()

/**
 * Makes the browser look whether the card is done. Firefox does at a submission only. In Chromium an empty one
 * stays in line behind the running work, and with 64 of them on macOS, or 32 on Windows, the graphics process of
 * the whole browser stands still until that is done. There a question is enough.
 */
const look = (queue: GPUQueue) => {
  if (navigator.userAgent.includes('Firefox/')) queue.submit([])
  // it is refused when the graphics process ends, which the awaited answer says as well
  else queue.onSubmittedWorkDone().catch(() => {})
}

const hasten = <T>(queue: GPUQueue, answer: Promise<T>): Promise<T> => {
  const waits = waiting.get(queue) ?? { open: 0 }
  waiting.set(queue, waits)
  clearTimeout(waits.timer)
  waits.open++
  const began = performance.now()
  const lookAgain = () => {
    look(queue)
    // a timer of less than a millisecond runs at once
    waits.timer = setTimeout(lookAgain, Math.max(1, (performance.now() - began) / 10))
  }
  waits.timer = setTimeout(lookAgain, 1)
  return answer.finally(() => { if (--waits.open === 0) clearTimeout(waits.timer) })
}

/**
 * `GPUBuffer.mapAsync()`, answered as soon as the graphics card is done. The buffer goes first and the queue
 * second, since a buffer does not say which device it belongs to. From `@banou/ponyfill/webgpu` only, as a
 * method of an object the caller holds (see the root entry).
 *
 *     import { mapAsync } from '@banou/ponyfill/webgpu'
 *     await mapAsync(buffer, device.queue, GPUMapMode.READ)
 *
 * ## What was measured, on what, and when
 *
 * 2026-12-25: ms from a submission until its result is mapped, without and with this, in turns within one
 * page, for three questions that keep a card busy for ever longer.
 *
 * | | tiny | longer | long |
 * | --- | --- | --- | --- |
 * | Firefox 161, Linux, Radeon 890M | **100**, 2 | **101**, 35 | **303**, 190 |
 * | Firefox 153, macOS | **104**, 2 | **102**, 22 | **208**, 120 |
 * | Firefox 164 (Nightly), macOS | 0, 0 | 15, 15 | 113, 113 |
 * | Chrome 158, Linux, Radeon 890M | 3.2, 2.2 | 28, 28 | 164, 165 |
 * | Chromium 151, macOS | 0.4, 0.4 | 8, 8 | 71, 71 |
 * | WebKit 26.5, macOS | 0, 0 | 16, 16 | 114, 114 |
 *
 * Windows and phones were not measured. Read in the source: Firefox up to 163 looks whether the card is done
 * at every submission and otherwise ten times a second (`POLL_TIME_MS` in `WebGPUParent.cpp`), and 164 waits
 * on a thread of its own instead (bug 1870699). Chromium looks when a message for the card arrives, 2 ms
 * after the last one, and then every millisecond (`command_buffer_stub.cc`).
 *
 * ## The pick
 *
 * While an answer is awaited, the browser is made to look: a millisecond after the latest wait began, and then
 * each time after another tenth of the time waited, with one timer for all waits of a queue. So a request that
 * never ends costs less and less. In Firefox an empty submission does it, and elsewhere another
 * `onSubmittedWorkDone()`: with empty submissions and a new wait every 40 ms behind a job of 0.7 s, Chromium 151
 * on macOS held up the pages of other sites for 0.4 s.
 *
 * Take both functions from here when the order of their answers matters. In WebKit 26.5 this `mapAsync` came
 * after the platform's own `onSubmittedWorkDone()` that was asked for later, in 33 of 40 cases.
 */
export const mapAsync = (buffer: GPUBuffer, queue: GPUQueue, mode: GPUMapModeFlags, offset?: number, size?: number): Promise<void> =>
  hasten(queue, buffer.mapAsync(mode, offset, size))

/** `GPUQueue.onSubmittedWorkDone()`, taking the queue first, answered as soon as `mapAsync` from this entry is. */
export const onSubmittedWorkDone = (queue: GPUQueue): Promise<void> => hasten(queue, queue.onSubmittedWorkDone())

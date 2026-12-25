/** How many answers of a queue are awaited, and the timer of its next look. */
const waiting = new WeakMap<GPUQueue, { open: number, timer?: ReturnType<typeof setTimeout> }>()

const hasten = <T>(queue: GPUQueue, answer: Promise<T>): Promise<T> => {
  const waits = waiting.get(queue) ?? { open: 0 }
  waiting.set(queue, waits)
  clearTimeout(waits.timer)
  waits.open++
  const began = performance.now()
  const look = () => {
    queue.submit([])
    // a timer of less than a millisecond runs at once
    waits.timer = setTimeout(look, Math.max(1, (performance.now() - began) / 10))
  }
  waits.timer = setTimeout(look, 1)
  return answer.finally(() => { if (--waits.open === 0) clearTimeout(waits.timer) })
}

/**
 * `buffer.mapAsync(mode, offset, size)`, with the buffer as the first argument and the queue of its device as the second,
 * since a buffer does not say which device it belongs to.
 *
 *     import { mapAsync } from '@banou/ponyfill/webgpu'
 *     await mapAsync(buffer, device.queue, GPUMapMode.READ)
 */
export const mapAsync = (buffer: GPUBuffer, queue: GPUQueue, mode: GPUMapModeFlags, offset?: number, size?: number): Promise<void> =>
  hasten(queue, buffer.mapAsync(mode, offset, size))

/** `queue.onSubmittedWorkDone()`, with the queue as the first argument. */
export const onSubmittedWorkDone = (queue: GPUQueue): Promise<void> => hasten(queue, queue.onSubmittedWorkDone())

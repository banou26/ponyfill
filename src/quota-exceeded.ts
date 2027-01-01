/** The platform's own `QuotaExceededError` class where there is one, as Chrome throws it. */
export const quotaExceeded = (message: string): DOMException => {
  // TypeScript's DOM lib does not declare the class yet
  const Refusal = (globalThis as { QuotaExceededError?: new (message: string) => DOMException }).QuotaExceededError
  return Refusal ? new Refusal(message) : new DOMException(message, 'QuotaExceededError')
}

/** Firefox's own name for what the specifications call `QuotaExceededError`. */
export const isFirefoxRefusal = (error: unknown): boolean =>
  (error as { name?: unknown } | null | undefined)?.name === 'NS_ERROR_FILE_NO_DEVICE_SPACE'

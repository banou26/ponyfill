/** Whether this is WebKit. A worker has no `vendor`, and there only WebKit says AppleWebKit without Chrome. */
export const isWebKit = (): boolean => {
  const { vendor, userAgent = '' } = (globalThis.navigator ?? {}) as Partial<Navigator>
  return vendor === undefined
    ? userAgent.includes('AppleWebKit/') && !userAgent.includes('Chrome/')
    : vendor === 'Apple Computer, Inc.'
}

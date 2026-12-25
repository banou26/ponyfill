import { join } from 'node:path'
import { build } from 'vite-plus'

/** What the package ships, by the path a page imports it from. */
export const built = build({ root: join(import.meta.dirname, '..'), logLevel: 'silent', build: { write: false } }).then(outputs =>
  new Map<string, string>([outputs].flat().flatMap(output => 'output' in output ? output.output : [])
    .flatMap(file => file.type === 'chunk' ? [[`/${file.fileName}`, file.code] as const] : [])))

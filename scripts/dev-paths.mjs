import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
export const DEFAULT_DEV_HOME = path.join(PROJECT_ROOT, '.tmp-dist/locket-dev')

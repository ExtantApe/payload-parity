import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Tests read the kit from its source, so they run before the kit has been built.
const kit = (file: string): string => fileURLToPath(new URL(`../provider-kit/src/${file}`, import.meta.url))

export default defineConfig({
  resolve: {
    alias: [
      { find: '@extantape/parity-provider-kit/contract', replacement: kit('contract.ts') },
      { find: '@extantape/parity-provider-kit', replacement: kit('index.ts') },
    ],
  },
})

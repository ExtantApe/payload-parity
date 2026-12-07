import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Tests read the provider kit from its source, so they do not need a build first.
export default defineConfig({
  resolve: {
    alias: {
      '@extantape/parity-provider-kit': fileURLToPath(new URL('../provider-kit/src/index.ts', import.meta.url)),
    },
  },
})

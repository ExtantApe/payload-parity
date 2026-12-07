import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Tests read the workspace packages from source, so they need no build first.
const src = (p: string) => fileURLToPath(new URL(p, import.meta.url))
export default defineConfig({
  resolve: {
    alias: {
      '@extantape/parity-provider-kit': src('../provider-kit/src/index.ts'),
      '@extantape/parity-core': src('../core/src/index.ts'),
    },
  },
  test: { environment: 'jsdom', setupFiles: ['./test/setup.ts'], globalSetup: ['./test/global-setup.ts'] },
})

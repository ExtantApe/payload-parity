import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const src = (name: string) => fileURLToPath(new URL('../../packages/' + name + '/src/index.ts', import.meta.url))
export default defineConfig({
  resolve: {
    alias: {
      '@extantape/parity-core': src('core'),
      '@extantape/parity-provider-kit': src('provider-kit'),
      '@extantape/parity-ui': src('ui'),
    },
  },
})

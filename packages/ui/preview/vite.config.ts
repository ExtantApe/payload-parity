import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Dev only. Not part of the package or its build.
const src = (p: string) => fileURLToPath(new URL(p, import.meta.url))
export default defineConfig({
  root: src('.'),
  plugins: [react()],
  resolve: {
    alias: {
      '@extantape/parity-provider-kit': src('../../provider-kit/src/index.ts'),
      '@extantape/parity-core': src('../../core/src/index.ts'),
      '@extantape/parity-ui': src('../src/index.ts'),
    },
  },
  server: { host: '127.0.0.1' },
})

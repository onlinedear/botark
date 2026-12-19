import { defineConfig } from 'electron-vite'
import { rendererAlias, rendererPlugins, sharedAlias } from './vite.shared.mts'

export default defineConfig({
  main: {
    resolve: { alias: sharedAlias },
    // The ACP SDK ships ESM only; bundle it so the CJS main bundle never has to require() it.
    build: { minify: true, externalizeDeps: { exclude: ['@agentclientprotocol/sdk'] } }
  },
  preload: {
    resolve: { alias: sharedAlias },
    build: { minify: true }
  },
  renderer: {
    resolve: { alias: rendererAlias },
    plugins: rendererPlugins(),
    build: { minify: true }
  }
})

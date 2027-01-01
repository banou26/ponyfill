import { defineConfig } from 'vite-plus'

export default defineConfig({
  fmt: { semi: false, singleQuote: true },
  lint: {
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    rules: {
      'vite-plus/prefer-vite-plus-imports': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
    options: { typeAware: true, typeCheck: true },
    overrides: [
      {
        files: ['tests/**'],
        rules: {
          'no-floating-promises': 'off',
          'no-unused-vars': 'off',
          'no-unused-expressions': 'off',
        },
      },
    ],
  },
  build: {
    outDir: 'build',
    target: 'esnext',
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    lib: {
      entry: { index: 'src/index.ts', storage: 'src/storage.ts', permissions: 'src/permissions.ts', locks: 'src/locks.ts', 'file-system': 'src/file-system.ts', webtransport: 'src/webtransport.ts', 'web-audio': 'src/web-audio.ts', 'web-messaging': 'src/web-messaging.ts', webrtc: 'src/webrtc.ts', 'media-source': 'src/media-source.ts', 'black-picture': 'src/black-picture.ts', 'media-element': 'src/media-element.ts', fullscreen: 'src/fullscreen.ts', dialog: 'src/dialog.ts', focus: 'src/focus.ts', canvas: 'src/canvas.ts', cache: 'src/cache.ts', 'video-rvfc': 'src/video-rvfc.ts', 'abort-signal': 'src/abort-signal.ts', 'finalization-registry': 'src/finalization-registry.ts', fetch: 'src/fetch.ts', webgpu: 'src/webgpu.ts', window: 'src/window.ts' },
      formats: ['es', 'cjs'],
    },
    rollupOptions: {
      // the docs ship once, in the .d.ts
      output: { comments: { jsdoc: false } },
    },
  },
})

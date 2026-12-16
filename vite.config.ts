import { defineConfig } from 'vite'

export default defineConfig({
  css: {
    postcss: {
      plugins: [{
        postcssPlugin: 'boteam-text-size',
        // Scale app typography while keeping the layout and vendor styles in logical pixels.
        Declaration(declaration) {
          if (!['font', 'font-size', 'line-height'].includes(declaration.prop)) return
          const file = declaration.source?.input.file ?? ''
          if (!/[/\\]src[/\\]/.test(file) || file.includes('node_modules') || declaration.value.includes('--font-scale')) return
          declaration.value = declaration.value.replace(/(\d+(?:\.\d+)?)px\b/g,
            (_, size: string) => `calc(${size}px * var(--font-scale, 1))`)
        },
      }],
    },
  },
  build: {
    license: { fileName: 'licenses/renderer.txt' },
    // Desktop assets are local files. Avoid parsing icon sets as base64 at startup.
    assetsInlineLimit: 512,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules\/(react|react-dom|scheduler)\// },
          ],
        },
      },
    },
  },
})

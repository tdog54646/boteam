import { defineConfig } from 'vite'

export default defineConfig({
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

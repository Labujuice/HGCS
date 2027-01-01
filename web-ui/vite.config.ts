import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // Split heavy vendor code out of the app chunk (was a single
        // >500 kB bundle, PR#9 review P2). hls.js is large and only needed
        // for HLS video; leaflet/react change rarely and cache well.
        manualChunks(id: string) {
          if (id.includes('node_modules/hls.js')) return 'hls'
          if (id.includes('node_modules/leaflet')) return 'leaflet'
          if (id.includes('node_modules/react')) return 'react'
          return undefined
        },
      },
    },
  },
})

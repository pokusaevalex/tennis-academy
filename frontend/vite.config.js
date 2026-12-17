import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],

    server: {
    proxy: {
      '/availability': 'http://127.0.0.1:8000',
      '/reservations': 'http://127.0.0.1:8000',
      '/staff': 'http://127.0.0.1:8000',
      '/profile': 'http://127.0.0.1:8000',
      '/family': 'http://127.0.0.1:8000',
      '/clinic-categories': 'http://127.0.0.1:8000',
      '/clinic-sessions': 'http://127.0.0.1:8000',
      '/clinic-enrollments': 'http://127.0.0.1:8000',
      '/signup': 'http://127.0.0.1:8000',
      '/login': 'http://127.0.0.1:8000',
      '/logout': 'http://127.0.0.1:8000',
      '/me': 'http://127.0.0.1:8000',
          },
  },
})

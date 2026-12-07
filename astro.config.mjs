import { defineConfig } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  site: 'https://texasrepublicansunited.com',
  output: 'static',
  trailingSlash: 'never',
  build: { format: 'file' },
  vite: {
    plugins: [tailwindcss()],
    server: {
      allowedHosts: ['dev.texasrepublicansunited.com'],
    },
  },
});

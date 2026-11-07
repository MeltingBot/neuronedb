import { defineConfig } from 'vite';

// Paquet en mode bibliothèque (npm run build) : dist/index.js (ESM, client du thread principal) et le
// Worker (moteur) en morceau séparé. Rien n'est chargé à l'import : le Worker n'est créé qu'à open().
export default defineConfig({
  // URL du Worker relative au paquet : il est servi là où l'hôte le place.
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: true,
    minify: false,
    lib: {
      entry: 'src/index.ts',
      formats: ['es'],
      fileName: 'index',
    },
  },
  worker: { format: 'es' },
});

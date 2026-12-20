import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        captureToast: fileURLToPath(new URL('./capture-toast.html', import.meta.url)),
        captureEditor: fileURLToPath(new URL('./capture-editor.html', import.meta.url))
      }
    }
  }
});

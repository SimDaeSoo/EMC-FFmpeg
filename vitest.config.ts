import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'url';

export default defineConfig({
  resolve: {
    alias: [
      // tsconfig.json의 "@*": ["./src/*"] 와 동일하게 매핑
      { find: /^@coverage\/(.*)$/, replacement: fileURLToPath(new URL('./coverage/$1', import.meta.url)) },
      { find: /^@(.*)$/, replacement: fileURLToPath(new URL('./src/$1', import.meta.url)) },
    ],
  },
});

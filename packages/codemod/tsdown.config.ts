import {defineConfig} from 'tsdown';

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['esm', 'cjs'],
    dts: true,
    clean: true
  },
  // The bin is never imported, so it needs no CJS build and no declarations.
  {
    entry: ['src/bin.ts'],
    format: ['esm'],
    dts: false
  }
]);

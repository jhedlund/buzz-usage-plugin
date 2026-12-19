// One self-contained ES module with no runtime imports: React and every
// capability come from the injected ctx. Same contract as buzz-threads-plugin.
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

const manifest = JSON.parse(readFileSync('manifest.json', 'utf8'));

export default defineConfig({
  publicDir: false,
  build: {
    // Readable output: the release branch is what Buzz installs, so keep it reviewable.
    minify: false,
    lib: { entry: 'src/plugin.js', formats: ['es'], fileName: () => 'plugin.js' },
    rolldownOptions: { output: { codeSplitting: false } },
  },
  plugins: [{
    name: 'page-contract',
    enforce: 'pre',
    resolveId(id) {
      if (/^react(?:-dom)?(?:\/|$)/.test(id) || id === '@buzz/author') {
        throw new Error('Host capabilities are supplied by Buzz; take them from ctx');
      }
    },
    generateBundle(_options, bundle) {
      const outputs = Object.values(bundle);
      const page = outputs[0];
      if (outputs.length !== 1 || page?.type !== 'chunk' || page.imports.length) {
        throw new Error('Page API v1 requires one self-contained JS module, without separate assets');
      }
      if (!page.exports.includes('apply')) throw new Error('Export apply(ctx)');
      if (!page.exports.includes('inject')) throw new Error('Export inject');
      this.emitFile({ type: 'asset', fileName: 'manifest.json', source: JSON.stringify(manifest, null, 2) });
    },
  }],
});

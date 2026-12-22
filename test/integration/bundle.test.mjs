import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

test('bundling the package does not pull in the optional Node audio engines', async () => {
  const { metafile } = await build({
    entryPoints: [fileURLToPath(import.meta.resolve('@ai-ecoverse/pi-audio'))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    outdir: 'unused',
    metafile: true,
    logLevel: 'silent',
  });
  const engines = Object.keys(metafile.inputs).filter((file) => file.includes('web-audio-api'));
  assert.deepEqual(engines, []);
});

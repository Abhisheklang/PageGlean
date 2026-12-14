// Copies the playground assets from public/ into dist/public/,
// minifying the JavaScript and CSS on the way. The readable sources
// in public/ stay the ones people edit and review; only the built
// output the server ships is minified. Everything else (the page
// itself, icons, logos) is copied as it stands.
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(root, 'public');
const outputDir = path.join(root, 'dist', 'public');

await rm(outputDir, { recursive: true, force: true });
await mkdir(outputDir, { recursive: true });
await cp(sourceDir, outputDir, { recursive: true });

for (const name of ['app.js', 'theme-init.js', 'styles.css']) {
  const source = await readFile(path.join(sourceDir, name), 'utf8');
  const result = await transform(source, {
    loader: name.endsWith('.css') ? 'css' : 'js',
    minify: true,
    target: name.endsWith('.css') ? undefined : 'es2020',
  });
  await writeFile(path.join(outputDir, name), result.code);
}

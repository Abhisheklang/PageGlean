// Builds the package twice from the same source: ES modules into
// dist/esm and CommonJS into dist/cjs, each with type declarations.
// A package.json marker in each output folder tells Node and
// TypeScript which module system the files there use, since the
// package itself is typed as a module.
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tsc = path.join(root, 'node_modules', 'typescript', 'bin', 'tsc');

rmSync(path.join(root, 'dist'), { recursive: true, force: true });
for (const config of ['tsconfig.esm.json', 'tsconfig.cjs.json']) {
  execFileSync(process.execPath, [tsc, '-p', path.join(root, config)], { stdio: 'inherit' });
}
writeFileSync(path.join(root, 'dist', 'esm', 'package.json'), '{"type":"module"}\n');
writeFileSync(path.join(root, 'dist', 'cjs', 'package.json'), '{"type":"commonjs"}\n');

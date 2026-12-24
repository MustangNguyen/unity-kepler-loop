#!/usr/bin/env node
import { existsSync } from 'node:fs';

const entry = new URL('../dist/index.js', import.meta.url);

if (!existsSync(entry)) {
  console.error('Build kepler-loop first: npm run build in the kepler-loop repository.');
  process.exitCode = 1;
} else {
  const hasControllerRoot = process.argv.slice(2).some(arg => arg === '--controller-root' || arg.startsWith('--controller-root='));
  if (!hasControllerRoot) process.argv.splice(2, 0, '--controller-root', process.cwd());
  await import(entry.href);
}

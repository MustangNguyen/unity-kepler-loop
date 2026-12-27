import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export function pathsInside(root: string, file: string) {
  const subpath = relative(root, file);
  return subpath !== '' && subpath !== '..' && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath);
}

export function resourceFile(resourcesDir: string, path: string) {
  try {
    const root = resolve(resourcesDir);
    const logical = resolve(root, path);
    if (!pathsInside(root, logical)) throw new Error('Invalid resource path');
    const physical = realpathSync(logical);
    if (!pathsInside(realpathSync(root), physical) || !statSync(physical).isFile()) throw new Error('Invalid resource file');
    return { physical, path: relative(root, logical).split(sep).join('/') };
  } catch {
    throw new Error(`Evidence file is missing or outside Resources: ${path}`);
  }
}

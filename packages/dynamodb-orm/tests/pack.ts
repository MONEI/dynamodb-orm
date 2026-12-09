import {execFileSync} from 'node:child_process';
import {mkdirSync, readdirSync, renameSync} from 'node:fs';
import {join} from 'node:path';

/** Packs the package in `dir` into `into` and moves the extracted tarball to `into/node_modules/<name>`. */
export function packInto(dir: string, into: string, name: string): string {
  // pnpm pack runs prepack, so this also proves the tarball gets a fresh build.
  execFileSync('pnpm', ['pack', '--pack-destination', into], {cwd: dir, stdio: 'ignore'});
  const tarball = readdirSync(into).find((f) => f.endsWith('.tgz'));
  if (!tarball) throw new Error('pnpm pack produced no tarball');
  execFileSync('tar', ['-xzf', tarball], {cwd: into});
  const target = join(into, 'node_modules', name);
  mkdirSync(join(target, '..'), {recursive: true});
  renameSync(join(into, 'package'), target);
  return target;
}

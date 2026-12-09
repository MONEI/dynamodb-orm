import {spawnSync} from 'node:child_process';
import {mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {packInto} from '../../dynamodb-orm/tests/pack.js';

describe('packed codemod tarball', () => {
  const codemodDir = join(import.meta.dirname, '..');
  let dir: string;
  let codemod: string;
  let bin: (args: string[]) => {status: number | null; stdout: string; stderr: string};

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dynamodb-orm-codemod-pack-'));
    codemod = packInto(codemodDir, dir, '@monei-js/dynamodb-orm-codemod');
    symlinkSync(
      realpathSync(join(codemodDir, 'node_modules/ts-morph')),
      join(dir, 'node_modules/ts-morph')
    );
    bin = (args) =>
      spawnSync(process.execPath, [join(codemod, 'dist/bin.js'), ...args], {
        cwd: dir,
        encoding: 'utf8'
      });
  }, 120_000);

  afterAll(() => {
    if (dir) rmSync(dir, {recursive: true, force: true});
  });

  it('ships the dist entry files, the README, the LICENSE and the manifest', () => {
    // Shared chunks carry a content hash in their name, so only the entry files are pinned.
    const files = (readdirSync(codemod, {recursive: true}) as string[]).filter(
      (f) => !/^dist\/src-[\w-]+\.c?js$/.test(f)
    );
    expect(files.sort()).toEqual([
      'LICENSE',
      'README.md',
      'dist',
      'dist/bin.js',
      'dist/index.cjs',
      'dist/index.d.cts',
      'dist/index.d.ts',
      'dist/index.js',
      'package.json'
    ]);
  });

  it('runs the bin and exits 2 with the usage on a bad command line', () => {
    const run = bin([]);
    expect(run.stdout).toBe(
      'usage: dynamodb-orm-codemod <tsconfig> [--dry-run] [--source <module>]... [--target <module>] [--zod <module>]\n'
    );
    expect(run.status).toBe(2);
  });

  // Exit 1 means a TODO is left, so a crash must not exit 1.
  it('exits 3 when the codemod fails', () => {
    const run = bin(['missing/tsconfig.json']);
    expect(run.stderr).toContain('missing/tsconfig.json');
    expect(run.status).toBe(3);
  }, 60_000);
});

import {execFileSync, spawnSync} from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, it, onTestFinished} from 'vitest';

const pkgDir = join(import.meta.dirname, '..');
const root = join(pkgDir, '../..');
let work: string;
let installed: string;

const node = (args: string[]) =>
  execFileSync(process.execPath, args, {cwd: work, encoding: 'utf8'}).trim();

/** Packs the package in `dir` into `into` and moves the extracted tarball to `into/node_modules/<name>`. */
function packInto(dir: string, into: string, name: string): string {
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

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'dynamodb-orm-pack-'));
  installed = packInto(pkgDir, work, '@monei-js/dynamodb-orm');
  // What a consumer's install adds next to the package: the peer dependency and the dependencies.
  mkdirSync(join(work, 'node_modules/@aws-sdk'));
  for (const dep of ['@aws-sdk/client-dynamodb', '@aws-sdk/util-dynamodb', 'zod']) {
    symlinkSync(realpathSync(join(pkgDir, 'node_modules', dep)), join(work, 'node_modules', dep));
  }
}, 120_000);

afterAll(() => {
  if (work) rmSync(work, {recursive: true, force: true});
});

describe('packed tarball', () => {
  it('ships dist for both entry points', () => {
    // Shared chunks carry a content hash in their name, so only the entry files are pinned.
    const files = readdirSync(join(installed, 'dist'), {recursive: true}) as string[];
    expect(files.filter((f) => !/-[\w-]{8}\.(d\.c?ts|c?js)$/.test(f)).sort()).toEqual([
      'index.cjs',
      'index.d.cts',
      'index.d.ts',
      'index.js',
      'zod',
      'zod/index.cjs',
      'zod/index.d.cts',
      'zod/index.d.ts',
      'zod/index.js'
    ]);
  });

  it('resolves and loads both subpaths in ESM', () => {
    const out = node([
      '--input-type=module',
      '-e',
      `for (const s of ['@monei-js/dynamodb-orm', '@monei-js/dynamodb-orm/zod']) { await import(s); console.log(import.meta.resolve(s)); }`
    ]);
    expect(out.split('\n').map((u) => u.slice(u.indexOf('/node_modules/')))).toEqual([
      '/node_modules/@monei-js/dynamodb-orm/dist/index.js',
      '/node_modules/@monei-js/dynamodb-orm/dist/zod/index.js'
    ]);
  });

  it('resolves and loads both subpaths in CJS', () => {
    const out = node([
      '-e',
      `for (const s of ['@monei-js/dynamodb-orm', '@monei-js/dynamodb-orm/zod']) { require(s); console.log(require.resolve(s)); }`
    ]);
    expect(out.split('\n').map((p) => p.slice(p.indexOf('/node_modules/')))).toEqual([
      '/node_modules/@monei-js/dynamodb-orm/dist/index.cjs',
      '/node_modules/@monei-js/dynamodb-orm/dist/zod/index.cjs'
    ]);
  });
});

describe('packed codemod tarball', () => {
  const codemodDir = join(root, 'packages/codemod');
  let dir: string;
  let bin: (args: string[]) => {status: number | null; stdout: string; stderr: string};

  beforeAll(() => {
    // Its own directory: the pack and the extraction above would collide in `work`.
    dir = mkdtempSync(join(tmpdir(), 'dynamodb-orm-codemod-pack-'));
    const codemod = packInto(codemodDir, dir, '@monei-js/dynamodb-orm-codemod');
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
    const codemod = join(dir, 'node_modules/@monei-js/dynamodb-orm-codemod');
    // Shared chunks carry a content hash in their name, so only the entry files are pinned.
    const files = (readdirSync(codemod, {recursive: true}) as string[]).filter(
      (f) => !/^dist\/src-[\w-]+\.c?js$/.test(f)
    );
    expect(files.sort()).toEqual([
      'LICENSE',
      'README.md',
      'dist',
      'dist/bin.cjs',
      'dist/bin.d.cts',
      'dist/bin.d.ts',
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

describe('a consumer library', () => {
  // A library emits declarations for its exported models, so every type they are built from must be public.
  it('emits declarations for an exported model and schema', () => {
    writeFileSync(
      join(work, 'models.ts'),
      [
        "import {model} from '@monei-js/dynamodb-orm';",
        "import {extendZod} from '@monei-js/dynamodb-orm/zod';",
        "import {z} from 'zod';",
        'extendZod(z);',
        'export const schema = z.object({id: z.string().hashKey(), at: z.date().storage("seconds")});',
        "export const Things = model('Things', schema);"
      ].join('\n')
    );
    const tsc = join(pkgDir, 'node_modules/typescript/bin/tsc');
    const args = [
      '--declaration',
      '--emitDeclarationOnly',
      '--strict',
      '--skipLibCheck',
      '--module',
      'nodenext',
      '--outDir',
      'out',
      'models.ts'
    ];
    const run = spawnSync(process.execPath, [tsc, ...args], {cwd: work, encoding: 'utf8'});
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  }, 60_000);
});

describe('a consumer without Zod', () => {
  // Zod is an optional peer: the main entry's declarations, shared chunks included, must not import it.
  it('type-checks the main entry without Zod installed and without skipLibCheck', () => {
    // Its own directory and a copy of the package: from `work`, module resolution would walk up to work/node_modules/zod.
    const dir = mkdtempSync(join(tmpdir(), 'dynamodb-orm-no-zod-'));
    onTestFinished(() => rmSync(dir, {recursive: true, force: true}));
    mkdirSync(join(dir, 'node_modules/@aws-sdk'), {recursive: true});
    mkdirSync(join(dir, 'node_modules/@monei-js'));
    cpSync(installed, join(dir, 'node_modules/@monei-js/dynamodb-orm'), {recursive: true});
    for (const dep of ['@aws-sdk/client-dynamodb', '@aws-sdk/util-dynamodb', '@types']) {
      symlinkSync(realpathSync(join(pkgDir, 'node_modules', dep)), join(dir, 'node_modules', dep));
    }
    writeFileSync(
      join(dir, 'plain.ts'),
      "import {Condition} from '@monei-js/dynamodb-orm';\nexport const c = new Condition('id').eq(1);\n"
    );
    const tsc = join(pkgDir, 'node_modules/typescript/bin/tsc');
    const run = spawnSync(
      process.execPath,
      [tsc, '--noEmit', '--strict', '--module', 'nodenext', '--types', 'node', 'plain.ts'],
      {
        cwd: dir,
        encoding: 'utf8'
      }
    );
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  }, 60_000);
});

describe('release manifests', () => {
  const read = (p: string) => JSON.parse(readFileSync(join(root, p), 'utf8'));
  const packageDirs = ['packages/dynamodb-orm', 'packages/codemod'];
  const published = packageDirs.map((dir) => read(`${dir}/package.json`));

  it('keeps the root manifest private and differently named', () => {
    const rootPkg = read('package.json');
    expect(rootPkg.private).toBe(true);
    expect(published.map((p) => p.name)).not.toContain(rootPkg.name);
  });

  it('builds on prepack, ships dist and the README, and never forces provenance', () => {
    for (const p of published) {
      expect(p.scripts.prepack, p.name).toBe('pnpm build');
      expect(p.files, p.name).toEqual(['dist', 'README.md']);
      expect(p.publishConfig, p.name).not.toHaveProperty('provenance');
    }
    expect(readdirSync(root)).not.toContain('.npmrc');
    expect(statSync(join(root, 'CHANGELOG.md')).isFile()).toBe(true);
  });

  // npm packs a LICENSE from the package directory only, never the repository root's.
  it('gives each package a copy of the root LICENSE', () => {
    const license = readFileSync(join(root, 'LICENSE'), 'utf8');
    for (const dir of packageDirs) {
      expect(readFileSync(join(root, dir, 'LICENSE'), 'utf8'), dir).toBe(license);
    }
  });
});

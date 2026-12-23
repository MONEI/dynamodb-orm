# dynamodb-orm — Dev Guide

pnpm workspace for `@monei-js/dynamodb-orm` (core + `@monei-js/dynamodb-orm/zod`, in `packages/dynamodb-orm`) and `@monei-js/dynamodb-orm-codemod` (bin `dynamodb-orm-codemod`, in `packages/codemod`). Public repo, MIT, owned by MONEI Digital Payments S.L. User docs: `README.md`, `docs/migration-from-dynamoose.md`, `docs/benchmarks.md`.

## Commands (root)

```sh
pnpm lint              # oxlint
pnpm format            # oxfmt (pnpm check: verify only, as CI does)
pnpm typecheck         # tsc --noEmit per package
pnpm test              # unit + type tests, the snippet gate, the packed-tarball tests and the codemod fixture
                       #   tests (the codemod's scripts build the library first); real network is blocked
pnpm test:integration  # both packages: the library's tests and the codemod's integration test
                       # needs DynamoDB Local on 127.0.0.1:8000:
                       #   docker run --rm -p 8000:8000 amazon/dynamodb-local:3.3.2
pnpm check:package     # build + publint + attw (--profile node16)
pnpm bench             # CPU benchmark on a stub client (builds dist, runs a bundle under plain node)
pnpm test:bench        # benchmark smoke + gate tests
pnpm equivalence:local # local mode only, see below
pnpm equivalence:audit # the row audit, see below
```

Run `pnpm format && pnpm lint && pnpm typecheck && pnpm test && pnpm check:package` after every change. Run `pnpm test:integration` after any change to a write, read, update, query, transaction or batch path, after any change to `packages/dynamodb-orm/equivalence/local/*` (the local-mode, sample and audit tests are integration tests), and after any change to the codemod's schema or model transforms (`packages/codemod/tests/integration/schema-semantic.test.ts` checks the stored items of its output).

## Rules

- **Private-code boundary.** This repo is public. Never commit the schemas, model, table or service names, account ids, sampled items or test files of a private consumer codebase. CI fixtures are synthetic. Gitignored and never committed: `docs/plans/`, `.equivalence-local/`. Before a push, grep `git ls-files` for private names.
- **The oracle is dynamoose 4.2.0 from npm, pinned exactly in `devDependencies`.** Stored items must stay byte-identical to it, except for the entries in `equivalence/allowlist.ts`. Each entry cites a numbered difference (`D3: …`) of the migration guide's "Allowlisted differences" and the guide section that describes it (`tests/equivalence-guards.test.ts` checks both). A private codebase's own dynamoose build is compared only in the local mode below, never in tracked files.
- **Equivalence first.** A behaviour change starts as a corpus case in `equivalence/corpus.ts` (or `update-corpus.ts`), run on both sides. An accepted difference needs an allowlist entry with a numbered reason and a guide section; a stale entry fails.
- **Expected test values are literals** from the DynamoDB API reference or from bytes dynamoose 4.2.0 produced. Never compute them with this lib's own code. No tautological or redundant tests.
- **Integration tests check raw stored items** (a raw SDK `GetItem`/`Scan`), not only what the lib returns. They use DynamoDB Local only; never point a test at real AWS. A test of a script that calls an AWS service other than DynamoDB sends it to a stub on 127.0.0.1 (`AWS_ENDPOINT_URL_<SERVICE>`) and preloads `tests/fixtures/local-mode/loopback-only.ts` (see `tests/integration/audit.test.ts`).
- **Snippet gate.** Every `ts` block in `README.md`, the migration guide and `packages/codemod/README.md` compiles (`tests/docs-snippets.test.ts`): lib and codemod blocks against the source entry points, dynamoose blocks against dynamoose 4.2.0's types. Any other fence language must be `sh` or `text`.
- **No import side effects.** Importing either entry point changes no global, prototype or env, and builds no client (`tests/plan.test.ts`). So `src/` never imports `zod` at runtime (it writes Zod globals): type imports only, and `extendZod(z)` takes the caller's Zod.
- **`M.options.defaults` lists paths, never values.** To read a Zod 4 default calls it (it can be a clock or an id generator), so no code that describes a model reads `defaultValue`.
- **Fail loud** where dynamoose warns, guesses or sends an invalid request: `ConfigError` (model setup, or the first key/condition/query value whose field validates asynchronously), `ExpressionError` (paths, conditions, updates, keys, batches, transactions), `ValidationError` (schema), `MarshallError` (a value that cannot be stored), `UnprocessedError` (a batch that DynamoDB did not finish after the retries, where dynamoose resolves with what is left). Only `update(item)` with a non-object throws a `TypeError`.
- **Codemod fixtures** (`packages/codemod/tests/fixtures`) are expected output byte for byte; oxfmt skips them. The codemod's TODO marker is `TODO(dynamodb-orm)`. The codemod's integration test reuses the library's equivalence harness and allowlist (D2, D9) and `tests/integration/setup.ts`. A change to any of them also runs `pnpm --filter @monei-js/dynamodb-orm-codemod test:integration`.
- **Release traps:** the root manifest stays private and named `dynamodb-orm-workspace`; each package builds on `prepack`, ships `dist` + `README.md` (the codemod leaves out `dist/bin.cjs` and `dist/bin.d.*`) and has a copy of the root `LICENSE`; `provenance` lives only on the `release.yml` publish flag, never in `publishConfig` or `.npmrc`. `packages/dynamodb-orm/tests/package-exports.test.ts` guards them for both manifests.
- **Release:** set the package's `version` and its `CHANGELOG.md` entry, then push its tag: `v<version>` for the library, `codemod-v<version>` for the codemod; `release.yml` publishes it. Never publish by hand from an agent session.

## Benchmark gate

`pnpm bench --gate` (CI, every PR, `BASELINE` = the base commit's build). Gated rows: `create`, `get`, `update` on `order`. Pass = the whole 99% interval meets lib/raw ≤ 1.5× and dynamoose/lib ≥ 10× (dynamoose 4.2.0, pinned exactly), and no regression > 15% vs base (p < 0.01). A straddling interval reruns once, then fails. Method and numbers: `packages/dynamodb-orm/benchmarks/README.md`, `docs/benchmarks.md`.

## Local modes (private consumer codebase)

Scripts that run a private consumer codebase against this lib. They write only to gitignored dirs. Results stay in `.equivalence-local/`, and none is committed.

- **Equivalence local mode** (`packages/dynamodb-orm/equivalence/local/`). Each side is a module of ready models built by the codebase's own model factory, with its extra methods: `EQUIVALENCE_MODELS` (the old side: dynamoose models only; `EQUIVALENCE_ALLOW_LIB_OLD_SIDE=1` lets the tests put models of this lib there) and `EQUIVALENCE_LIB_MODELS` (this lib's side). Models pair by table name; no pair exits 1. `run.ts` (also env `EQUIVALENCE_INSTANCE`, `EQUIVALENCE_ORACLE`, `EQUIVALENCE_PROJECT`, `EQUIVALENCE_STAGE`, default `dev`, never `prod`) writes a manifest with its stage; `pnpm equivalence:sample [manifest-<file>.json]` reads those tables and writes `samples-<file>.json` (`SAMPLE_SIZE`, default 20; a table it cannot read exits 1); a second `run.ts` runs, per sampled item, a read, a write-back, a cross write-back and the built-in updates (`bridge.ts`), plus the consumer steps of `EQUIVALENCE_STEPS`, each from the sampled row, on DynamoDB Local. `EQUIVALENCE_REASONS` excuses a model with no sample (`<model>`), an uncovered path (`<model>:<path>`), a write both sides refuse (`<model>:<step>:<path>:<old error>/<new error>`) or a consumer step that compares no write on a sampled model (`<model>:<step>:uncompared`); a difference always fails, and a built-in JS error (`TypeError`, `RangeError`, …) on either side is a difference. `pnpm equivalence:local <samples file>` compares another sample set and writes `manifest-`, `report-` and `summary-<file>` into `.equivalence-local/` only.
  - The oracle is the codebase's own dynamoose build, not 4.2.0. `EQUIVALENCE_ORACLE` is the directory of that package (install it under `.equivalence-local/`, with its own `package.json` and `pnpm install --ignore-workspace`); `run.ts` stops when it is unset or is not the package `EQUIVALENCE_INSTANCE` resolves.
  - `run.ts` deletes every `AWS_*` env var, sets dummy credentials, refuses a non-local endpoint, and requires each side of a pair to read a row only DynamoDB Local holds. It never deletes a table it did not create: a pair whose table DynamoDB Local already holds fails, unless `EQUIVALENCE_DROP_LOCAL_TABLES=1` (a stopped run leaves its tables).
  - `sample.ts` sends `Scan` only, in its own process, and stops unless the credentials' STS account equals `EQUIVALENCE_ACCOUNT`. Before that, it refuses a manifest of stage `prod` or one that names a prod table. Read-only credentials of a non-production account only.
- **Row audit** (`equivalence/local/audit.ts`, `pnpm equivalence:audit`): the only local-mode script allowed on a production account. Read-only credentials, `DescribeTable` and `Scan` only, the STS check of `sample.ts`, table names from the models of `EQUIVALENCE_LIB_MODELS` with `EQUIVALENCE_PROJECT` and `EQUIVALENCE_STAGE`. It writes `.equivalence-local/audit-<stage>.json` only: counts, schema paths, zod issue codes and error class names. Never a row value, a record key, a scan position, an undeclared attribute name or an error message, on disk or on the console. While the codebase runs, the console and both output streams only count writes. `tests/integration/audit.test.ts` checks this on fixtures.
  - Per table: a `DescribeTable` estimate, then a parallel `Scan` in segments (one per `EQUIVALENCE_AUDIT_SEGMENT_BYTES` of the table size, default 1 GiB), paced to `EQUIVALENCE_AUDIT_RCU` read units per second (default 100). At 100 units a second, the scan reads about 800 KB a second, about 22 minutes per GB: a full prod audit can take hours. Raise the budget only within the table's spare read capacity.
  - Resume: run the same command again. The file keeps the counts of each finished segment. A rerun of an unfinished audit skips those segments and keeps each table's segment count; a finished audit starts again. Delete the file to start a new audit by hand. A table with an unfinished segment stays incomplete, and the run exits 1.
  - `changed` counts a path whose stored value the whole schema's output changes; `filled` counts a path the output adds, as a default does. An `invalid_union` issue also lists each option's issues with its `branch`. `dottedNames.names` is a lower bound: the largest count of one segment.

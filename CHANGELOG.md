# Changelog

All notable changes to `@monei-js/dynamodb-orm` and `@monei-js/dynamodb-orm-codemod` are recorded here.

## Unreleased

### codemod

- A file with CRLF line endings keeps them. Before, the codemod wrote it with LF, so git could show every line as
  changed. It could also leave a blank first line, and spaces on the blank lines of a moved method. A file with both
  endings gets the more frequent one.
- The comments between the parameters of a method that moves into `.extend({...})` stay. Before, they were lost, with
  no TODO. A parameter list on more than one line stays on more than one line. The comments of a `this` parameter go
  with it.
- A run adds no TODO comment when the same one is already on a line above the parameter it is about.
- The comments in a schema that converts stay. Before, they were lost, with no TODO. A comment above an attribute or at
  the end of its line stays with its field, and one inside the attribute goes above the field. The comments of the
  schema settings go with the options.
- A TODO comment above an attribute moves with it, so a run does not add the same one above the schema.

## codemod 0.1.6

- The codemod sees a use in the short forms `{x}` and `export {x}`. Before, it could delete or rename an import that
  such a form still used, with no TODO, so the converted file did not compile. The same applies to a model and a schema
  of the file. The key or the export name stays: `{C}` becomes `{C: Condition}`.
- `export {transaction as tx}` exports dynamodb-orm's `transaction`. Before, it became invalid code.
- When some `model(...)` calls of a file convert and others do not, the dynamoose import that stays gets another name:
  `model as dynamooseModel`. Before, the file had two imports named `model`.
- The model's name stays in a parameter's default. Before, it became `this`, which TypeScript refuses there.
- A TODO is no longer lost when the same comment is already above a property of a schema that converts.

## codemod 0.1.5

- A method that moves into `.extend({...})` keeps the value of its multi-line strings. Before, the codemod also
  indented the lines inside a template literal or a string with a line continuation, with no TODO. If you ran an
  older version, check the multi-line strings in the methods it moved.
- A TODO comment moves with its method. Before, the comment was lost when it was about a one-line arrow function or
  a parameter, and only the run's list named it.
- A TODO about a parameter or a type of an object literal's method goes above that method.
- A run adds no TODO comment when the same one is already above the method or the statement around it.

## dynamodb-orm 0.3.0

- **Breaking:** `batchGet`, `batchPut` and `batchDelete` throw an `UnprocessedError` when DynamoDB leaves keys or
  items unprocessed after the retries. Before, the call resolved, and only `unprocessedKeys` or `unprocessedItems`
  showed it. `e.unprocessed` holds the keys or items as you passed them, and `e.items` the items a `batchGet` read.
  Pass `{returnUnprocessed: true}` to get the old result. Code that sets `batchRetries: 0` and retries on its own
  needs this option.
- A caller can change its array while a batch call runs. Before, a `batchPut` could lose the unprocessed items.
- An abort during the `all(delay)` wait or the backoff of `batchGet`, `batchPut` and `batchDelete` rejects the call
  at once, with an `AbortError` like the SDK's. Before, it took effect only when the next request was sent.
- New method `pages()` on a query and a scan: `for await (const page of M.query('id').eq('x').pages())` reads page
  by page. Each page is one request, sent when the loop asks for it, and has the shape of a one-page `exec()`
  result. `break` stops the requests, and each loop starts again at the first page. `pages({client, abortSignal})`
  sets the client and the abort signal of every request. `pages()` after `all()`, `count()` or `parallel()` throws
  an `ExpressionError`. `exec()` sends the same requests and gives the same results as before.

## codemod 0.1.4

- A read of `unprocessedKeys` or `unprocessedItems` on a dynamoose batch result gets a TODO, because the call now
  throws instead. The migration guide names the reads that it can miss. The TODO names `returnUnprocessed`, which
  needs `dynamodb-orm` 0.3.0.

## codemod 0.1.3

- `x.save()` is proven by the rule `x.delete()`, `x.withDefaults()` and `spyOn(x, 'save')` already used, so the
  same item gets the same answer for each call. A `for…of` element of a query, scan or `batchGet` result, a `[x]`
  pattern, a fallback between two reads of one model and a `let` set only from one model now convert to
  `M.create(x, …)`. Before, they got a TODO, while `spyOn(x, 'save')` on the same item converted.
- `x.save()` on an item that is new on one path and read on another gets a TODO: `keepCreatedAt: true` would
  store a new item without `createdAt`.
- `x?.withDefaults()` becomes `(x == null ? undefined : M.withDefaults(x))`. Before, it lost its stop at `null`.
- A type assertion (`<T>x`) keeps the value, as `x as T` does.
- A TODO for an optional chain that goes on past `x?.save()`, `x?.delete()` or `x?.withDefaults()` says so,
  instead of the TODO for an unproven item.

## codemod 0.1.2

- `x.toJSON()` and `x?.toJSON()` on an item that a model read are converted also when a wrapper's item type
  declares its own `toJSON` (a read with `attributes` in a shared model factory). Before, such a call was left
  unchanged with no `TODO`, and `tsc` refused the output.

## dynamodb-orm 0.2.4

- Reads are faster. A stored item is unmarshalled and read in one pass, and each stored value finds its type with
  one key lookup. Stored items, update expressions and read results do not change.
- An attribute value with more than one type key is read by its first key. DynamoDB never returns such a value.

## dynamodb-orm 0.2.3

- An update can remove one key of a `z.record` whose keys are optional (any key type but an enum or a literal),
  also when its values are required lists or objects. A record keyed by an enum or a literal keeps each key required.
- An update refuses to remove the `createdAt` timestamp (D18): its default would stamp the update's time as the
  creation time. dynamoose removes the attribute.
- Equivalence audit: `console.Console` stays a class while output is muted, and `EQUIVALENCE_AUDIT_MAX_SEGMENTS`
  caps the segments scanned per table (a capped table is marked `sampled`).

## dynamodb-orm 0.2.2

- Under `unknownKeys: 'dynamoose'`, the values of a `z.record` keep their undeclared keys at any depth, on a whole-item
  write and on an update, whole or by path, as dynamoose's `key.**` does. Before, Zod stripped them. Only a record
  whose key schema is a plain string, enum, literal or template literal with no overwrite check is restored, and
  only when Zod returns every key it was given; a union of records is not. Nothing is put back below a transform, an overwrite check, a pipe (a codec too) or a `.catch()`.

## dynamodb-orm 0.2.1

- A mark (`hashKey`, `rangeKey`, `index`, `combine`, `storage`) after `.default(fn)` keeps `fn`: each item calls it.
  Before, the mark called `fn` once, and every item got that one value.

## dynamodb-orm 0.2.0

- A model exposes `schema` and `options`, read-only: what `model()` resolved (keys, indexes, combine, the storage
  of each Date path, Set paths with their stored type, the paths of defaults, timestamps, unknown keys).
  `options` is frozen plain data, built on first read; `schema` is the Zod schema as given. `extend()` refuses the two names as methods now.
- `options.sets` gives `SS`, `NS` or `BS` for each Set path, and `null` for a Set whose element type is unknown or
  mixed. `options.defaults` lists the path of each `.default()` and `.prefault()`, also one under a transform,
  but no value: to read a default calls it. Both go into list elements as `items[]`.
- A `MarshallError` thrown while a stored item is read carries a `code`: `unreadableNumber`, `unsupportedType` or
  `protoKey`.
- Types `ResolvedOptions`, `ResolvedIndex`, `ResolvedTimestamp`, `SetType` and `MarshallErrorCode`.
- Repo scripts only, not in the package: the local equivalence mode (`pnpm equivalence:local`) takes dynamoose
  models only on the old side; `EQUIVALENCE_ALLOW_LIB_OLD_SIDE=1` lets tests put models of this lib there. It fails
  a pair whose table DynamoDB Local already holds; `EQUIVALENCE_DROP_LOCAL_TABLES=1` drops that table first. The
  key of a refused write in `EQUIVALENCE_REASONS` names the error of each side (`<old>/<new>`), and
  `<model>:<step>:uncompared` excuses a consumer step that compares no write. A write both sides accept must
  store equal items and return equal values.

## codemod 0.1.1

The first release of `@monei-js/dynamodb-orm-codemod` (bin `dynamodb-orm-codemod`).

- Rewrites a TypeScript project from dynamoose to dynamodb-orm: schemas to Zod plus model options, models,
  imports, conditions, transactions, the client calls, `save()`, `toJSON()`, `methods.set` and the deep type
  imports.
- Marks each shape it cannot convert with a `TODO(dynamodb-orm)` comment, and exits 1 when one is left.
- Lists the direct DynamoDB SDK imports with the API that replaces each.
- `--dry-run`, `--source`, `--target` and `--zod`; `migrate()` runs the same from a script.

## dynamodb-orm 0.1.0

The first release. Pre-release: the API may still change before 1.0.

- `model(name, schema, options)` with `get`, `create`, `delete`, `update`, `query`, `scan`, conditions,
  `transaction()` and the batch methods, in dynamoose call shapes, typed from the schema.
- Whole-item writes and top-level updates store the same bytes as dynamoose 4.2.0, as checked on DynamoDB
  Local. An update of a nested path does not. The known differences are listed in the migration guide.
- A `Date` and the timestamps are stored as epoch milliseconds by default, as dynamoose stores them. A
  model with `defaultDateStorage: 'iso'` stores ISO strings.
- Any Standard Schema validates whole items. The Zod 4 adapter (`@monei-js/dynamodb-orm/zod`) adds keys, indexes,
  `combine`, Date storage and per-path checks on updates; `extendZod(z)` adds them as Zod methods.
- Raw-SDK escape hatches: `{raw: true}`, `{rawKey: true}`, `{return: 'request'}` and a per-call `client` and
  `abortSignal` (on `get`, `create`, `update`, `delete` and `transaction()`), and
  `TransactionCanceledException` reasons with `CancellationReasons` kept.
- Batches send 100 keys or 25 items per request, retry unprocessed items up to 5 times with full-jitter
  backoff from 50 ms, and return what is still left.
- `.extend()` adds helpers to a model. `converter`, `toJSON`, `fromStored`, `createTableInput` and
  `isConditionalCheckFailed` replace the dynamoose helpers.
- Fails loud with `ConfigError`, `ExpressionError`, `ValidationError` and `MarshallError` where dynamoose
  warns or sends an invalid request.
- Importing the package has no side effects. Node 24 or later; ESM and CJS.
- Types `ItemOf`, `KeyInputOf`, `UpdateInputOf`, `CreateInputOf` and `ModelTypesOf` name what a model infers.
- A schema from Zod's `z.compile()` (Zod 4.5 or later) is supported as a model schema, with its field marks.

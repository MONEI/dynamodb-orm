# Migrating from dynamoose

dynamodb-orm keeps dynamoose 4.x's call shapes, and the stored bytes of whole items and of top-level updates,
apart from three top-level edge cases (D9, D10 and D14).
This guide lists what changes.

The stored bytes are checked against dynamoose 4.2.0 from npm. An update of a nested path does not store the
same item (see [Updates](#updates)), and a table whose Dates are not in milliseconds needs a setting (see
[the Date storage trap](#the-date-storage-trap)). Every known difference is in the
[allowlisted differences](#allowlisted-differences).

## What stays the same

- **Stored items.** For the same schema and input, a whole-item write (`create`, `save`, `batchPut`, a
  transaction put) and a top-level update store the same bytes as dynamoose 4.2.0, apart from D9, D10 and D14.
  An equivalence suite writes
  each case through both libraries on DynamoDB Local, compares the raw items, and has each library read the
  other's items. An update of a nested path does not store the same item: dynamoose 4.2.0 writes `{$SET:
{'a.b': 1}}` as a top-level attribute named `a.b` (D3 and D4 in the
  [allowlisted differences](#allowlisted-differences)). So a table that dynamoose code updated by nested paths
  can hold such attributes: look for them before you move. dynamodb-orm drops them on read (D12), so a read
  followed by a write of the whole item removes them. While old and new code share a table, make nested-path
  updates from dynamodb-orm only.
- **Table names.** `${prefix}${name}${suffix}`.
- **Call shapes.** `get(key)`, `create(item)`, `update(key, changes)` and `update(item)`, `delete(key)`, the
  query and scan chains, the `Condition` chain (with `ne`), raw `{ConditionExpression, …}` objects,
  `Model.transaction.*`, `batchGet`, `batchPut` and `batchDelete`. A model with only a hash key also takes a
  bare key: `User.get('u1')`.
- **Result fields.** Query results carry `lastKey`, `count`, `queriedCount` and `timesQueried`; scan results
  carry `scannedCount` and `timesScanned`.
- **`{return: 'request'}`** on `get`, `create`, `update`, `delete` and `transaction()` gives the SDK input
  instead of sending it. Queries and scans have no equivalent (see [Removed](#removed)).
- **Placeholders.** Expressions use dynamoose's numbering: one number per condition term and per update path
  name, `#aN_0.#aN_1` for a nested condition path, `:vN_1, :vN_2` for `in` and `between` values, the update
  after the condition. A test that pins the request text or parses it keeps passing. Where dynamoose sends a
  broken request (a condition on `list[0]` names an attribute called `list[0]`), this lib addresses the element.
- **Client calls.** A client that has the method of a request (the SDK's aggregated `DynamoDB` class, or a test
  stand-in) gets that method call, `ddb.getItem(input)`, as dynamoose made it. Any other client gets
  `send(new GetItemCommand(input))`. A spy on `ddb.getItem` and `mockClient(DynamoDB)` keep seeing the requests.

## Steps

1. Install `@monei-js/dynamodb-orm`, `@aws-sdk/client-dynamodb` and `zod`.
2. Run [the codemod](#the-codemod). It converts each dynamoose `Schema` to a Zod schema plus model options,
   and each call site by the [changed APIs](#changed-apis). Convert by hand what it marks with a TODO.
3. Check the [Date storage](#the-date-storage-trap) of every model that reads an existing table.
4. Run your type check and your tests. Read [tests that change](#tests-that-change).

## The codemod

`@monei-js/dynamodb-orm-codemod` rewrites a TypeScript project from dynamoose to dynamodb-orm. It reads the
project through its `tsconfig.json` and transforms each source file of it. It skips declaration files and
files in `node_modules`, and writes only the files whose text changed.

```sh
npm install --save-dev @monei-js/dynamodb-orm-codemod
npx @monei-js/dynamodb-orm-codemod tsconfig.json --dry-run   # lists the files it would change
npx @monei-js/dynamodb-orm-codemod tsconfig.json
```

- **What it converts.** `new dynamoose.Schema(def, settings)` becomes a Zod object plus a `<name>Options`
  object (keys, indexes, `combine`, Date storage, timestamps). `dynamoose.model()` becomes `model()`. The
  call sites move to the [changed APIs](#changed-apis): named imports, `Condition`, `transaction` (and
  `vi.spyOn(orm, 'transaction')`), the client calls, `save()`, `toJSON()`, `methods.set` to `extend()`,
  `conformToSchema` to `fromStored`, deep `dynamoose/dist/*` type imports to the exported types, and
  `e instanceof ConditionalCheckFailedException` to `isConditionalCheckFailed(e)`.
- **TODO markers.** A shape it cannot convert safely stays as it is, with a `// TODO(dynamodb-orm): …`
  comment that says why and what to do. A schema or a `model()` with any part that does not convert stays
  whole, and so does the code that depends on it. Fix each TODO by hand, or change the code and run the
  codemod again. A second run over converted code changes nothing. `item.save()`, `item.delete()` and
  `item.withDefaults()` become calls on the item's model, so they convert only where the codemod proves the
  table: the item comes from `new M(…)`, `M.get`, `M.batchGet` or `M.query`/`M.scan`, and `M` is an import,
  or a const set to one or to a `model(…)` call that the same run converts, that the file does not change
  (`M.get = …`, `Object.assign(M, …)`). Every value the item can hold, in its declaration and in each plain `x = …` of the same
  function, must come from that one model. A `save()` on an item that is new on one path and read on another gets a
  TODO: `keepCreatedAt: true` would store the new item without `createdAt`. An import is trusted: the codemod does not check what the exporting
  file set it to, so an export of `Object.assign(M, {get: …})` is still rewritten. It does not follow an
  import to its `model(…)` call, as each model that a factory returns, or that a package ships as types
  only, would then get a TODO. Review these rewrites in the diff.
- **Unprocessed keys and items.** A read of `unprocessedKeys` or `unprocessedItems` on a batch result
  (`r.unprocessedKeys`, `const {unprocessedItems} = …` or `({unprocessedItems: x} = …)`) gets a TODO, see
  [Batches](#batches). Some reads get none, for example `r['unprocessedItems']`, `'unprocessedItems' in r`, a
  computed key in a pattern, an assignment pattern that is nested or in a `for…of` head, and a read from a value
  with a type of your own (a helper's result type, an annotated variable, or a fallback such as
  `ok ? await M.batchPut(…) : {unprocessedItems: [] as Row[]}`). Search for both names.
- **Exit code.** 0 when nothing is left to do, 1 when a TODO is left, 2 for a bad command line, 3 when the
  codemod failed. A TODO is left when the run finds a shape that it cannot convert, also with `--dry-run`
  and also when an earlier run marked that shape. The codemod counts shapes, not comments: a
  `TODO(dynamodb-orm)` comment above code that now converts does not count.
- **Direct SDK imports.** It lists each named value import (`import {GetItemCommand} from …`) from
  `@aws-sdk/client-dynamodb`, `@aws-sdk/lib-dynamodb` and `@aws-sdk/util-dynamodb`, with the dynamodb-orm API
  that usually replaces it. It does not list type-only, namespace, default or side-effect imports,
  `require()` calls or re-exports. It does not change the imports, except that it removes a
  `ConditionalCheckFailedException` import whose uses it all rewrote.
- **Formatting.** It does not format what it writes. Run the project's formatter after it.
- **dynamoose must resolve.** It reads the project's types, so the project must still resolve `dynamoose`
  when it runs. Remove dynamoose after the run.

| option              | what it does                                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `--dry-run`         | computes the changes and lists the files, writes nothing                                                            |
| `--source <module>` | a module that re-exports dynamoose (repeat it for more). `dynamoose` and any `@<scope>/dynamoose` always count      |
| `--target <module>` | the module the rewritten code imports dynamodb-orm names from. Default `@monei-js/dynamodb-orm`                     |
| `--zod <module>`    | the module the converted schemas read Zod from, as `import * as z from '<module>'`. Default `import {z} from 'zod'` |

A codebase that wraps dynamoose in its own module (`@acme/db` re-exports dynamoose and adds helpers) passes
that module as a source and, when the wrapper re-exports dynamodb-orm after the move, as the target:

```sh
npx @monei-js/dynamodb-orm-codemod tsconfig.json --source @acme/db --target @acme/db
```

The same run is a function, `migrate({tsconfig, sources, target, zod, dryRun})`. It returns `changed` (each
file's path and new text), `todos` (`file`, `line`, `message`) and `sdkImports`.

## Changed APIs

| dynamoose                                              | dynamodb-orm                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `new dynamoose.Schema(def, settings)`                  | a Zod object (or any Standard Schema) plus model options                       |
| `dynamoose.model(name, schema)`                        | `model(name, schema, options)`                                                 |
| `dynamoose.X`                                          | named imports: `Condition`, `transaction`, `setClient`, `converter`, …         |
| `dynamoose.aws.ddb()`, `dynamoose.aws.ddb.set(client)` | `getClient()`, `setClient(client)`                                             |
| `dynamoose.aws.ddb.revert()`                           | `setClient()`: the next call gets a new default client                         |
| `vi.spyOn(dynamoose, 'transaction')`                   | `vi.spyOn(orm, 'transaction')`: `transaction()` calls go through `orm`         |
| `dynamoose.aws.converter()`                            | `converter`: `marshall`, `unmarshall`, `convertToAttr` with the SDK's options  |
| `dynamoose.Table.defaults.set({prefix, suffix})`       | `setDefaults({prefix, suffix})`                                                |
| `new M(obj)`                                           | a deep copy typed as the item, with a non-enumerable `toJSON`. Nothing is sent |
| `item.save()`                                          | `M.create(item, {overwrite: true})`, plus `keepCreatedAt: true` for a read     |
| `item.toJSON()`                                        | `toJSON(item)`                                                                 |
| `item.withDefaults()`                                  | `M.withDefaults(item)`: a copy with the missing defaults, unchecked, sync      |
| `new M(raw).conformToSchema({type: 'fromDynamo'})`     | `M.fromStored(raw)`, synchronous                                               |
| `M.methods.set(name, fn)`                              | `M.extend({name() {…}})`, see [extend()](#extend)                              |
| `M.table().name`                                       | `M.tableName`                                                                  |
| `M.table().hashKey`, `M.table().rangeKey`              | `M.hashKey`, `M.rangeKey` (attribute names)                                    |
| `M.table().create({return: 'request'})`                | `M.createTableInput()` (on-demand billing)                                     |
| `schema.getIndexes(M)`, `schema.attributes()`          | `M.schema`; `M.options`: keys, indexes, Date, Set and default paths            |
| `new dynamoose.Condition(…)` passed to a model         | `M.condition()…`, typed from the schema                                        |
| `InstanceType<typeof dynamoose.Condition>`             | `Condition`                                                                    |
| `e instanceof ConditionalCheckFailedException`         | `isConditionalCheckFailed(e)`                                                  |
| deep imports from `dynamoose/dist/*`                   | the exported types: `QueryResponse<T>`, `UpdateOptions`, `ItemOf<M>`, …        |

## Removed

- **Item instances.** An item is a plain object (with a non-enumerable `toJSON`, see [tests that change](#tests-that-change)): there is no `item.save()`, `item.delete()` (use
  `M.delete(key)`), `item.original()` or `item.populate()`.
- **Callbacks.** A call that sends requests returns a Promise, and `pages()` returns an async iterable.
- **`populate` and serializers.**
- **`dynamoose.type.*`.** Declare the field in the schema. `COMBINE` becomes the `combine` option.
- **Attribute `get` and `set` modifiers, and `forceDefault`.** A Zod transform does the work of a `set`
  modifier, and it runs on keys and condition values too. Nothing transforms a value on read: a field whose
  transform returns another type (`z.date().transform((d) => d.toISOString())`) reads back as stored, not as a
  `Date`. A transform piped into an output schema (`.transform(f).pipe(schema)`) reads back as that output
  schema describes it. On a create, a `.default()` at any depth goes through the field's checks and transforms
  before it is stored, as a dynamoose default goes through its `set` modifier. As in dynamoose, a null takes the
  default too where the field accepts null (`z.string().nullable().default('new')`), unlike a plain Zod parse; an
  update writes the null as given.
- **Transaction `get`.** Read with `get()` or `batchGet()`.
- **`query(…).getRequest()` and `scan(…).getRequest()`.** Queries and scans have no `{return: 'request'}`.
- **Table management.** The lib never creates or changes a table: the `create`, `update` and
  `waitForActive` settings are gone. Pass `M.createTableInput()` to your own `CreateTable` call.
- **The first attribute as the default hash key.** A model must name its hash key, by a model option or a
  `hashKey()` mark, or `model()` throws a `ConfigError`.

## The Date storage trap

dynamoose and dynamodb-orm both store a `Date` as a number of milliseconds by default, timestamps included.
A table written with another storage needs a setting. Without one, a model writes numbers next to the old
strings. On read, a stored value whose type does not match the path's storage is returned as stored: an old
item gives a string where the type says `Date`. Nothing throws; dynamoose 4.2.0 rejects such a read (D11).

Set the storage for the whole model with `defaultDateStorage`, or per field with `dates` or a `storage()`
mark. Timestamps follow `defaultDateStorage` unless their own `storage` says otherwise. A codebase whose
items hold ISO strings (for example, written through its own Zod→dynamoose converter that marks every Date
`iso`) sets `defaultDateStorage: 'iso'` on each model.

```ts
import {model} from '@monei-js/dynamodb-orm';
import {z} from 'zod';

export const Payment = model(
  'Payment',
  z.object({
    id: z.string(),
    paidAt: z.date(),
    dueAt: z.date().optional(),
    createdAt: z.date().optional(),
    updatedAt: z.date().optional()
  }),
  {
    hashKey: 'id',
    timestamps: true,
    defaultDateStorage: 'iso', // the table holds ISO strings
    dates: {dueAt: 'seconds'} // an attribute declared with storage: 'seconds'
  }
);
```

As in dynamoose, a timestamp whose field is a number stores milliseconds, a
timestamp in seconds is rounded down, and a Date attribute in seconds is rounded to the nearest second. A
number timestamp with a `storage` setting throws a `ConfigError` at `model()`: it is always milliseconds.

A `storage` mark also works inside a list, a record value or a union option:
`z.array(z.object({at: storage(z.date(), 'seconds')}))` stores each `at` in seconds.

## Timestamps

`timestamps: true`, or `{createdAt: {name, storage}, updatedAt: {name, storage}}`.

- **Declare the timestamp fields in the schema.** The lib sets their values, so a value from `.default()` is
  discarded, and they are not validated, as in dynamoose. With the Zod adapter a field can be required
  (`createdAt: z.date()`), so the item type keeps it required; a required field that takes no `Date` (no number,
  for a number field) throws a `ConfigError` at `model()`. With another Standard Schema, make them optional: a
  required one fails the first write.
- `createdAt` is set on `create`, and replaces a value the input carries. `create(item, {keepCreatedAt:
true})` keeps the input's value: use it to write back an item you read, as `item.save()` did.
- `updatedAt` is set on every write. So on a model with timestamps, `update(key, {})` only sets `updatedAt`.
  An `updatedAt` in the changes is ignored: an item you read and write back (`update(item)`) gets a new stamp.
  dynamoose writes both values, and DynamoDB rejects the update.
- Timestamp fields are not validated, as in dynamoose.

## Updates

```ts
import {ifNotExists, model} from '@monei-js/dynamodb-orm';
import {z} from 'zod';

const Cart = model(
  'Cart',
  z.object({
    id: z.string(),
    tags: z.set(z.string()).optional(),
    lines: z.array(z.string()).optional(),
    total: z.number().optional(),
    note: z.string().optional(),
    openedAt: z.date().optional()
  }),
  {hashKey: 'id'}
);

await Cart.update(
  {id: 'c1'},
  {
    note: 'gift', // a plain field is a $SET
    $ADD: {tags: ['sale'], lines: ['sku-1'], total: 5}, // Set elements, a list append, a number
    $SET: {openedAt: ifNotExists(new Date())}
  }
);
await Cart.update({id: 'c1'}, {$REMOVE: {note: null}}); // or $REMOVE: ['note']
```

- **`$ADD` with an array** is allowed on a Set field (the elements are added) and on a list field (they are
  appended). dynamoose accepts this at runtime; now the types do too.
- `$ADD` and `$DELETE` on a Set field need a Set or an array. A bare element throws.
- **`ifNotExists(value)`** in a `$SET` writes the value only when the attribute is not stored yet. It is
  refused on a combine source: the stored value may stay, so the combined attribute cannot be computed.
- An update that writes one path twice, or a path and a path inside it (`meta` and `meta.n`), throws an
  `ExpressionError`. DynamoDB rejects it.
- With the Zod adapter, each `$SET` value is checked against its field's schema, and transformed by it. As
  in dynamoose, a `$SET` of a parent writes it without the defaults of the nested fields it leaves out. Each
  element a `$ADD` appends to a list is checked against the list's element schema (the input element, for a list with a transform), and its undeclared keys
  are dropped. As in dynamoose, it is then stored as given: its transforms and defaults do not run. A number or Set operand of `$ADD` or `$DELETE` is a delta, so it is not checked. A
  refinement on the whole item does not run on an update.
- **A nested path changes the nested field.** `$SET`, `$ADD`, `$DELETE` and `$REMOVE` of `a.b` change `b`
  inside `a`, and a nested `Date` is stored in the storage of its path. dynamoose 4.2.0 writes or removes a
  top-level attribute named `a.b` instead (D3, D4), and rejects a nested `Date` (D5) or a key inside a list
  element (D6).
- **A nested value is checked** against its field: enum, `validate`, type (D7). dynamoose 4.2.0 checks
  nothing there. A nested write under a parent with its own check or transform is refused: write the whole
  parent. An undeclared nested key is dropped (D8). A truthy default that replaces a nested `$REMOVE` is
  checked, transformed and passed to the `set` hook as a `$SET` of it; a top-level one is written as given, as
  in dynamoose. A falsy default is not written, so its checks do not run on a remove. A `$REMOVE` of a
  required nested key is refused, but a key of a record keyed by any string is optional: removing it is allowed,
  even when the record's values are required lists or objects. A record keyed by an enum or a literal is
  exhaustive, so its keys stay required.
- Without the Zod adapter, updates are not checked against the schema. Standard Schema can only validate a
  whole value.
- An update with nothing to write throws an `ExpressionError` before sending. dynamoose sends an empty
  expression, which DynamoDB rejects.
- An update that writes none of a combine attribute's sources keeps the combine attribute as stored.
  dynamoose 4.2.0 refuses it (D9).
- `returnValues` takes all five DynamoDB values.

## Conditions

```ts
import {Condition, model} from '@monei-js/dynamodb-orm';
import {z} from 'zod';

const Invoice = model(
  'Invoice',
  z.object({id: z.string(), status: z.string(), dueAt: z.date(), lines: z.array(z.string())}),
  {hashKey: 'id'}
);

// A Date is converted to the path's storage: here, a number of milliseconds.
await Invoice.update(
  {id: 'i1'},
  {status: 'late'},
  {condition: Invoice.condition().where('dueAt').lt(new Date()).and().where('status').ne('paid')}
);

// Lists and maps compare as whole values.
await Invoice.delete({id: 'i1'}, {condition: new Condition('lines').eq(['a', 'b'])});
```

- **A `Date` is now allowed** in a condition or a query. It is converted to the path's stored form.
  dynamoose throws "Unsupported type passed" there. Stored-form values (ISO strings, epoch numbers) still
  work.
- **List and map equality** compares marshalled values, so an equal list in another order does not match.
- `attributeExists()` and `attributeNotExists()` are in the chain. The object form `{x: {exists: false}}`
  renders `attribute_not_exists`; dynamoose rendered `attribute_exists` for it.
- `M.condition()` is typed from the schema: an unknown key or a wrong value type does not compile. A
  `new Condition(…)` is checked against the model when the request is built, and an unknown key throws.
- These throw an `ExpressionError` before sending. dynamoose 4.2.0 sends something else:
  - an `undefined` value: dynamoose warns, and sends a placeholder with no value;
  - a `where()` with no comparison: dynamoose sends no condition at all;
  - an empty group, or `in()` with an empty array: dynamoose sends `AND ()` or `IN ()`;
  - an object form with two operators (`{n: {gt: 1, lt: 5}}`): dynamoose reads it as `gt` alone. Chain them
    instead;
  - a `not()` before `where()`, or at the end of the chain: dynamoose drops it, so the condition tests the
    opposite. Write `where('n').not().eq(1)`.
- `in()` without an array and an unknown operator in the object form throw an `ExpressionError`. dynamoose
  4.2.0 throws its own error there (a `TypeError`, an `InvalidFilterComparison`).
- A raw condition's placeholders must start with `#` (names) or `:` (values). Its plain values
  (`{':n': 100}`) are marshalled, as dynamoose does; `AttributeValue`s pass as given.
- **`returnValuesOnConditionCheckFailure: 'ALL_OLD'`** on `create`, `update`, `delete` and every
  `M.transaction.*` entry (`M.transaction.condition(key, condition, options)`) asks DynamoDB for the stored item
  when the condition fails. The SDK error is thrown with its class unchanged, and carries that item, read as
  `get` reads it, in `error.item`. A canceled `transaction()` carries one per entry in `error.items`
  (`undefined` for an entry with no item), each read by its model; an item of a raw entry is unmarshalled only.

## The whole-item set hook

The `set` model option replaces dynamoose's schema-level `set` setting. It takes an object and returns the
object to store.

- On a whole-item write it gets the stored-form item: validated, Dates in their stored form, timestamps set.
- On an update it runs once per `$SET` path, on the value wrapped in objects (`{meta: {name: 'x'}}` for
  `meta.name`); the value is read back from its output. A value the hook drops becomes a `$REMOVE`.
- On a key it runs once, on the whole key (`{id, sk}`), so it can read every key attribute. A key attribute
  the hook drops throws an `ExpressionError`.
- On a condition value it runs once per top-level attribute.
- It gets a deep copy, so changing its argument never changes your input.

## Unknown keys

Undeclared keys are dropped on write and on read, at every depth, except where the schema opens an object.
The `unknownKeys` option chooses which schemas open one:

- **`'zod'` (the default)** follows Zod. A `z.looseObject()` or `.catchall()` keeps its unknown keys. A
  `z.record()` keeps its own entries, and its siblings' unknown keys are dropped. A `z.object()` drops them.
  A `z.strictObject()` rejects them with a `ValidationError`.
- **`'dynamoose'`** follows the rule of a Zod→dynamoose converter that writes `saveUnknown`: a `z.record()`,
  `z.any()` or `z.custom()` field opens its parent object at every depth below it (`parent.**`), and a
  `z.looseObject()` or `.catchall()` is closed. A `$SET` value or an element a `$ADD` appends keeps the
  unknown keys of an opened object and drops those of a closed one, as a whole-item write does. The values of
  a `z.record()` keep their unknown keys too, also on a `$SET` of one entry. This holds only for a record whose key
  schema is a plain string, enum, literal or template literal with no overwrite check, and only when Zod returns
  every key it was given. Any other record, and a union of records, is stored as Zod returns it. Nothing is put back below a transform, an overwrite check, a pipe (a codec too) or a
  `.catch()`: their output need not line up with the input.

Use `'dynamoose'` when you convert schemas yourself from code that already maps Zod to dynamoose. In both
modes, a top-level `$SET` of an undeclared attribute is dropped, as in dynamoose. Without the Zod adapter,
reads keep every stored attribute.

To write an undeclared top-level attribute on purpose (a lease or a lock the schema does not model), pass
`{allowUndeclared: true}` to `update`. Its changes are then untyped, and each undeclared attribute is written as
given: no check, Dates in the default storage. A condition on it takes a raw condition object, `$REMOVE`
removes it without the option, and `get(key, {raw: true})` reads it. Declaring the field in the schema is
the better fix when you can change the schema.

```ts
import {model} from '@monei-js/dynamodb-orm';
import {z} from 'zod';

const Member = model('Member', z.object({id: z.string()}), {hashKey: 'id'});
const now = Date.now();
await Member.update(
  {id: 'm1'},
  {lockedUntil: now + 60_000},
  {
    allowUndeclared: true,
    condition: {
      ConditionExpression: 'attribute_not_exists(#lock) OR #lock < :now',
      ExpressionAttributeNames: {'#lock': 'lockedUntil'},
      ExpressionAttributeValues: {':now': {N: String(now)}}
    }
  }
);
```

## extend()

`M.extend({...})` replaces `M.methods.set()`.

```ts
import {model} from '@monei-js/dynamodb-orm';
import {z} from 'zod';

export const Account = model('Account', z.object({id: z.string(), email: z.string()}), {
  hashKey: 'id'
}).extend({
  async mustGet(id: string) {
    const account = await this.get(id);
    if (!account) throw new Error(`${this.name} ${id} not found`);
    return account;
  }
});

const ids = ['a1', 'a2'];
await Promise.all(ids.map(Account.mustGet)); // methods are bound to the model
```

- `this` is the model, with its types and the other methods.
- `extend()` adds the methods to the model and returns the same model.
- Each method is bound to the model, so you can pass it as a callback.
- A later `extend()` replaces a method an earlier one added, as `methods.set` does. A built-in name (`get`,
  `query`, …) throws a `ConfigError`. `schema` and `options` are built-in names too.
- A method is called as written. It gets no callback argument, and a synchronous method is not wrapped in a
  Promise.

## Queries and scans

- **`queriedCount` is DynamoDB's `ScannedCount`.** dynamoose reads a `QueriedCount` field that DynamoDB never
  returns, so its `queriedCount` is always `undefined`.
- A query with no equality on a hash key throws before sending, as in dynamoose 4.2.0 ("Index can't be found
  for query.").
- These throw before sending, where dynamoose 4.2.0 sends an invalid request or crashes: key conditions under
  an `or()` (a `TypeError`), `using()` of an undeclared index (sent as named) or of an index without an equality
  on its hash key (sent with no key condition), and `parallel()` on a query (a `TypeError`). `sort()` on a scan
  does not compile.
- `attributes([...])` narrows the item type to the named fields. A list whose names are not known at compile
  time (a `string[]`) types each item as a `Partial` of the item.
- `consistent()` and `count()` turn their setting on. They do not toggle it.
- `all(delay)` waits only before each next page.
- When a global and a local index both fit the conditions, the global one is chosen.
- `exec({client, abortSignal})` and `pages({client, abortSignal})` set the client and the abort signal of every
  request of that call. Without them, `query` and `scan` use the model's client or `setClient()`.
- `startAt({})` and `startAt(undefined)` start at the beginning. A `parallel()` scan's `lastKey` can be an
  array, one key per unfinished segment (its type says so; a plain scan's `lastKey` is one key). `startAt()`
  does not take it, because one request takes one key.

`pages()` reads a query or a scan page by page. Each page is one request, sent when the loop asks for it, and
has the shape of a one-page `exec()` result. This job continues where an earlier run stopped:

```ts
import {model} from '@monei-js/dynamodb-orm';
import {z} from 'zod';

const Reading = model(
  'Reading',
  z.object({sensor: z.string(), at: z.number(), value: z.number()}),
  {hashKey: 'sensor', rangeKey: 'at'}
);
const Job = model(
  'Job',
  z.object({
    id: z.string(),
    lastKey: z.record(z.string(), z.unknown()).optional(),
    finished: z.boolean().optional()
  }),
  {hashKey: 'id'}
);

const job = await Job.get('export');
if (!job?.finished) {
  const readings = Reading.query('sensor').eq('s1').limit(100).startAt(job?.lastKey);
  for await (const page of readings.pages()) {
    for (const reading of page) console.log(reading.at, reading.value);
    if (page.lastKey) await Job.update('export', {lastKey: page.lastKey});
  }
  await Job.update('export', {finished: true});
}
```

- The job stores its position after each page. A run that stops inside a page reads that whole page again, so an
  item can be handled twice.
- The last page has no `lastKey`, and `startAt(undefined)` starts at the beginning. So store the end separately,
  as `finished` does here.
- `limit()` is the maximum page size before the filter, not a total. A page can be empty, because of the filter
  or at the end, and is still given.
- `break` in the inner `for` loop leaves only that page. `break` in the `for await` loop stops the requests.
- Each loop over one `pages()` result starts again at its first page.
- `pages()` throws an `ExpressionError` after `all()`, `count()` or `parallel()`. The last two also do not
  compile.

## Transactions

```ts
import {DynamoDBClient} from '@aws-sdk/client-dynamodb';
import {model, transaction} from '@monei-js/dynamodb-orm';
import {z} from 'zod';

const Stock = model('Stock', z.object({sku: z.string(), count: z.number()}), {hashKey: 'sku'});

try {
  await transaction(
    [
      Stock.transaction.update({sku: 'a'}, {$ADD: {count: -1}}),
      Stock.transaction.create({sku: 'b', count: 1})
    ],
    {client: new DynamoDBClient({region: 'eu-west-1'})}
  );
} catch (e) {
  // The SDK error, unchanged (CancellationReasons included), with `reasons`: one code per entry.
  console.log((e as {reasons?: string[]}).reasons); // e.g. ['ConditionalCheckFailed', 'None']
}
```

- `M.transaction.create`, `update`, `delete` and `condition` return a Promise of the raw
  `{Put}`/`{Update}`/`{Delete}`/`{ConditionCheck}` object, as in dynamoose. `transaction([...])` takes them
  mixed with raw `TransactItems`.
- `transaction()` resolves to `undefined`. dynamoose resolves to `null`.
- `transaction()` uses its own `client` option, else `getClient()`. A model's `client` option does not reach
  it, because the entries are raw objects.
- It throws an `ExpressionError` before sending for no entries or more than 100, or for two model entries on
  one key. A raw `{Put}` does not say which attributes are its key, so it is not in that check.
- `M.transaction.condition(key, condition)` with an empty condition throws: DynamoDB rejects a
  `ConditionCheck` without one.

## Batches

- `batchGet` keeps the order of the keys. With `attributes`, it also reads the key attributes, so each item
  can take its place. dynamoose drops an item whose key it did not read.
- `batchPut` checks every item before it sends anything. A failed check rejects the call.
- Each `BatchGetItem` reads up to 100 keys and each `BatchWriteItem` writes up to 25 items; the requests
  run in parallel. What is left unprocessed is sent again up to 5 times, after a full-jitter exponential
  backoff from 50 ms. The model option `batchRetries` sets how many times; `batchRetries: 0` sends each request
  once.
- When keys or items are still unprocessed after the retries, the call throws an `UnprocessedError`. The other
  keys and items are processed. `e.unprocessed` holds the keys or items left, as you passed them and in that
  order. `e.items` holds the items a `batchGet` read; it is `undefined` for a write. dynamoose does not retry,
  and resolves with what is left.
- The error does not know the model's types. Cast `e.unprocessed` to `KeyInputOf<typeof M>[]`, or to
  `CreateInputOf<typeof M>[]` for a `batchPut`. Cast `e.items` to `ItemOf<typeof M>[]`.
- With `{returnUnprocessed: true}`, the call resolves and returns what is left: `batchGet` in
  `.unprocessedKeys`, as stored keys; `batchPut` in `unprocessedItems`, as the items you passed; `batchDelete`
  in `unprocessedItems`, as stored keys. Code that retries on its own sets `batchRetries: 0` on the model and
  passes this option.
- On a model with a key transform or a `set` hook, do not pass the returned stored keys again: they would be
  transformed twice. Catch the error and pass `e.unprocessed`.
- A `batchPut` of `e.unprocessed` is a new write: it makes new defaults and timestamps.
- An SDK error rejects the call unchanged. The other requests of the call go on, so a rejected `batchPut` or
  `batchDelete` can be partly done. Two equal keys throw an `ExpressionError` before sending.
- `batchGet(keys, {client, abortSignal})`, `batchPut(items, {…})` and `batchDelete(keys, {…})` take a per-call
  client and abort signal. Without them, they use the model's client or `setClient()`.

```ts
import {setTimeout} from 'node:timers/promises';
import {type KeyInputOf, model, UnprocessedError} from '@monei-js/dynamodb-orm';
import {z} from 'zod';

const Session = model('Session', z.object({id: z.string()}), {hashKey: 'id'});

try {
  await Session.batchDelete(['s1', 's2']);
} catch (e) {
  if (!(e instanceof UnprocessedError)) throw e;
  // Wait, then send only the keys that are left. You can also put them on a queue.
  await setTimeout(1000);
  await Session.batchDelete(e.unprocessed as KeyInputOf<typeof Session>[]);
}
```

## Stricter checks

dynamodb-orm throws where dynamoose skipped, warned or sent a bad request.

- **Whole-item validation.** Every write of a whole item runs the full schema, with its refinements and
  formats such as `z.uuid()`. So old data or test fixtures that dynamoose stored can fail when you write them
  again. Fix the data, or loosen the schema (for example `z.guid()` for ids that are not RFC UUIDs).
- **Paths.** An empty name (`a..b`, `.a`, `a.`), `a.b[0]c`, `[0].a`, and a `__proto__`, `constructor` or
  `prototype` segment throw. In an update, dynamoose 4.2.0 writes `a.` and `a.b[0]c` as top-level attributes
  and throws a `TypeError` on `a..b`, `.a` and `[0].a`. In a condition, it splits each path at its dots and
  sends the parts as written, an empty name too.
- **Values.** `NaN`, `Infinity` and numbers outside the safe integer range throw, as in dynamoose. A `Map`, a
  function, a class instance, an empty Set and a Set of mixed types throw. A stored integer too large for a
  number reads as a `bigint`, and a `bigint` is written as a number, so an item you read can be written back.
  Bytes read as a `Buffer`.
- **Undeclared fields.** With the Zod adapter, a hash key, range key, index field or combine field that the
  schema does not declare throws a `ConfigError` at `model()`: Zod would strip it.
- **Write types.** `create`, `new M()`, `batchPut`, `transaction.create` and the values of `update` take the
  schema's input type, and `$REMOVE` takes only declared paths.
- **Errors.** A schema failure is a `ValidationError` with `issues` and `path`. A value outside an enum and a
  value of the wrong type keep dynamoose's message (`status must equal ["A","B"], but is set to C`,
  `Expected n to be of type number, instead found type string.`), though the wrong type is a `ValidationError`,
  not dynamoose's `TypeMismatch`. Any other issue has the schema's message and the path. A bad model definition is a `ConfigError`, and so is a key, condition or query value whose
  field has an async check or transform, or one that throws (thrown by the first call that parses it). A bad path, update,
  condition, key or batch is an `ExpressionError`. A value that cannot be stored is a `MarshallError`. A
  `MarshallError` thrown while a stored item is read carries a `code`: `unreadableNumber`, `unsupportedType` or
  `protoKey`. Its message can quote a stored value; the `code` does not.
  A batch with keys or items left unprocessed after the retries is an `UnprocessedError`, see [Batches](#batches).
  `update(item)` with an argument that is not an object throws a `TypeError`. SDK errors are re-thrown
  unchanged.

## Tests that change

- `expect(item).toBeInstanceOf(M)` and `expect.any(M)` fail: items are plain objects. Compare the fields.
- `create()` resolves to the item with `Date` objects. dynamoose 4.2.0 resolves to the stored form, an ISO
  string or a number (D2). A test that compares the result with stored values changes.
- `vi.spyOn(item, 'save')` has nothing to spy on. Spy on `M.create`.
- `vi.spyOn(dynamoose, 'transaction')` becomes `vi.spyOn(orm, 'transaction')`: a named ESM import cannot be
  spied on, so `transaction()` calls go through the exported `orm` object. `vi.spyOn(Condition.prototype, …)`
  still works, because `M.condition()` returns a `Condition`.
- A snapshot of an item prints as dynamoose's item did (ISO strings, no `undefined` keys): an item made with
  `new M(x)` and an item a read returns have a non-enumerable `toJSON`, as dynamoose's had. `item.toJSON()`
  works on them at run time; the item type does not declare it, so typed code uses `toJSON(item)`.
- A `Condition` prints as `Condition {}` in a snapshot, as dynamoose's did: its state is in private fields.
- A model module mocked with `vi.mock()` makes instances (`new M(x)`) that print as `undefined`, as an automocked
  dynamoose item did: the model's prototype holds a `toJSON`, which the automock mocks.
- A batch call whose stub client always leaves keys or items unprocessed rejects with an `UnprocessedError`
  after the retries. To test the returned values, pass `returnUnprocessed: true` to the call. The model option
  `batchRetries: 0` skips the backoff.

## Allowlisted differences

The equivalence suite runs each case through dynamoose 4.2.0 from npm and through dynamodb-orm on DynamoDB
Local. It compares what each call returns, the raw stored items, and what each library reads from the other's
items. These are the known differences on the same input, numbered as the entries of
`equivalence/allowlist.ts` cite them. The suite fails on any other difference, and on an entry that no longer
differs. The [stricter checks](#stricter-checks) are differences too: each one throws where dynamoose did
something else.

Whole-item writes (`create`, `save`, a put, batches, transactions) store the same bytes. Top-level updates do
too, except D9, D10 and D14: D10 stores a list where dynamoose 4.2.0 stores a string set, and D9 and D14 are
top-level calls that one side writes and the other refuses or DynamoDB rejects. An update of a nested path
does not store the same item: D3 and D4 store something else for the same call, and D5 to D8 are calls that
one library refuses and the other writes. While old and new code share a table, make nested-path updates from
dynamodb-orm only, because it drops dynamoose's `a.b` attributes on read (D12).

1. **D1. Date storage.** With no storage setting, both store a `Date` and the timestamps as epoch
   milliseconds. `defaultDateStorage` sets the storage of a whole model; dynamoose sets it per attribute. No
   entry: the default is equal.
2. **D2. `create()` and `save()` resolve to Dates.** dynamodb-orm resolves to the item with `Date` objects.
   dynamoose 4.2.0 resolves to the stored form: an ISO string or an epoch number. The stored items are equal.
3. **D3. A nested `$SET`, `$ADD` or `$DELETE` writes the nested field.** `{$SET: {'a.b': 1}}` sets `b` inside
   `a`. dynamoose 4.2.0 writes a top-level attribute named `a.b` and leaves `a` as it was. Its set modifiers
   and hook run on that top-level value.
4. **D4. A nested `$REMOVE` removes the nested field**, also a nested path set to `undefined` and a list
   element (`tags[1]`). dynamoose 4.2.0 removes a top-level attribute named by the path, so nothing is
   removed.
5. **D5. A `Date` in a nested update** is stored in the storage of its path. dynamoose 4.2.0 rejects the
   update ("Unsupported type passed", or a `TypeError`).
6. **D6. An update of a key inside a list element or inside a schemaless object** is written. dynamoose
   4.2.0 throws a `TypeError`.
7. **D7. Nested values are checked.** dynamodb-orm refuses a nested value outside its enum or one that fails
   its `validate` or its type, a nested write under a parent or a record with its own check or transform, a
   nested object whose own keys fail their checks, and a `__proto__` or `constructor` segment. dynamoose 4.2.0
   runs none of these checks, and writes the path as a top-level attribute (D3).
8. **D8. An undeclared nested key is dropped**, and an update with nothing left throws "Nothing to update".
   dynamoose 4.2.0 writes the key as a top-level attribute named by the path.
9. **D9. An update that writes no combine source** keeps the combine attribute as stored. dynamoose 4.2.0
   refuses it ("You must update all or none of the combine attributes"), even when it writes no source.
10. **D10. A `$REMOVE` of a Set attribute and a `$SET` of a list in one update** store the list as a list
    (`L`). dynamoose 4.2.0 stores it as a string set (`SS`), and then cannot read the item.
11. **D11. A stored value of the wrong type is read as stored**: a number on an ISO Date path, a list on a Set
    path. dynamoose 4.2.0 rejects the read (`TypeMismatch`).
12. **D12. A top-level attribute named `a.b`** (one that dynamoose wrote, D3) is dropped on read with the Zod
    adapter. dynamoose 4.2.0 returns it.
13. **D13. `queriedCount` holds DynamoDB's `ScannedCount`.** dynamoose 4.2.0's is always `undefined`.
14. **D14. An update that carries `updatedAt` on a timestamped model** writes the lib's stamp only. dynamoose
    4.2.0 writes both values, and DynamoDB rejects the update.
15. **D15. An element that `$ADD` appends to a list with a transform** is stored as given on both sides.
    dynamodb-orm reads the list by the transform's output schema; dynamoose 4.2.0 reads it by the declared
    schema.
16. **D16. The [whole-item `set` hook](#the-whole-item-set-hook) runs after validation**, and its output is
    not validated again. dynamoose validates after the hook. Zod cannot run its transforms without its checks.
    No entry: no case of the suite shows it.
17. **D17. An update with nothing to write** throws before sending. dynamoose 4.2.0 sends an empty
    `UpdateExpression`, and DynamoDB rejects it. No entry: both calls fail.
18. **D18. An update that removes the `createdAt` timestamp** throws an `ExpressionError`. dynamoose 4.2.0
    removes the attribute. With a default on the field, this lib would otherwise write the update's time as the
    creation time.
19. **D19. A [batch call](#batches) that leaves keys or items unprocessed** sends them again. If any are still
    left after the retries, it throws an `UnprocessedError`, unless the call has `returnUnprocessed: true`.
    dynamoose 4.2.0 does not retry, and resolves with what is left. No entry: no case of the suite leaves
    anything unprocessed.

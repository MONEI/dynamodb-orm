import dynamoose from '@acme/dynamoose';
import {NoteModel, type Order, OrderModel} from '#models';
import * as models from '#models';

// A model whose reads this file sends to another table, after its declaration. Each case changes its own model.
// TODO(dynamodb-orm): dynamoose.Schema: define the model with model(name, schema, options)
declare const schema: InstanceType<typeof dynamoose.Schema>;
// TODO(dynamodb-orm): model(): the schema is not a new Schema() of this file: pass its Zod schema and options by hand
const ArchivedModel = dynamoose.model<Order>('Archived', schema);
const read = (k: {id: string}) => ArchivedModel.get(k);

// TODO(dynamodb-orm): model(): the schema is not a new Schema() of this file: pass its Zod schema and options by hand
const Assigned = dynamoose.model<Order>('Order', schema);
Assigned.get = read as typeof Assigned.get;
export async function assigned(key: {id: string}) {
  const item = await Assigned.get(key);
  // TODO(dynamodb-orm): save(): only new M(...).save() and x.save() on a const x = new M(...) or x = await M.get(...) of the same function, with M an import, or a const set to one or to a dynamoose model(…) call, and M not changed in this file, are converted: use M.create(item, {overwrite: true}), plus keepCreatedAt: true for an item that was read
  await item.save();
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

// TODO(dynamodb-orm): model(): the schema is not a new Schema() of this file: pass its Zod schema and options by hand
const Indexed = dynamoose.model<Order>('Order', schema);
Indexed['get'] = read as typeof Indexed.get;
export async function indexed(key: {id: string}) {
  const item = await Indexed.get(key);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

// TODO(dynamodb-orm): model(): the schema is not a new Schema() of this file: pass its Zod schema and options by hand
const Compound = dynamoose.model<Order>('Order', schema);
Compound.get ||= read as typeof Compound.get;
export async function compound(key: {id: string}) {
  const item = await Compound.get(key);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

// TODO(dynamodb-orm): model(): the schema is not a new Schema() of this file: pass its Zod schema and options by hand
const Deleted = dynamoose.model<Order>('Order', schema);
delete (Deleted as Partial<typeof Deleted>).get;
export async function deleted(key: {id: string}) {
  const item = await Deleted.get(key);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

Object.assign(OrderModel, {get: read});
export async function assignedImport(key: {id: string}) {
  const item = await OrderModel.get(key);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

// Changed by its name, read through the namespace.
Object.defineProperty(NoteModel, 'get', {value: read});
export async function definedImport(key: {id: string}) {
  const item = await models.NoteModel.get(key);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

// TODO(dynamodb-orm): model(): the schema is not a new Schema() of this file: pass its Zod schema and options by hand
const Defined = dynamoose.model<Order>('Order', schema);
Object.defineProperties(Defined, {get: {value: read}});
export async function defined(key: {id: string}) {
  const item = await Defined.get(key);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

// TODO(dynamodb-orm): model(): the schema is not a new Schema() of this file: pass its Zod schema and options by hand
const Prototyped = dynamoose.model<Order>('Order', schema);
Object.setPrototypeOf(Prototyped as object, {get: read});
export async function prototyped(key: {id: string}) {
  const item = await Prototyped.get(key);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

// A change through an alias changes the model it names.
// TODO(dynamodb-orm): model(): the schema is not a new Schema() of this file: pass its Zod schema and options by hand
const Aliased = dynamoose.model<Order>('Order', schema);
const Alias = Aliased;
Alias.get = read as typeof Alias.get;
export async function aliased(key: {id: string}) {
  const item = await Aliased.get(key);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…), read with M.get, or take by [0], a [x] pattern or for…of from M.batchGet or M.query/scan … .exec(), with one model M: an import, or a const in a block that holds the item, set to one or to a dynamoose model(…) call, and M not changed in this file, is converted, to M.delete(x)
  await item.delete();
}

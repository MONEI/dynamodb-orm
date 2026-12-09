import {createOrderModel, type Order, OrderModel} from '#models';

// Each item below may hold an item of a model other than the one the codemod could name. A rewrite would write to
// that model's table, so each gets a TODO.
const ArchivedModel = createOrderModel();
type Data = {id: string; status: string; total: number};

export async function destructured(data: Data) {
  let item = new OrderModel(data);
  [item] = [new ArchivedModel(data)];
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
  await item.delete();
}

export async function shorthand(data: Data) {
  let item = new OrderModel(data);
  ({item} = {item: new ArchivedModel(data)});
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
  await item.delete();
}

export async function looped(data: Data, archived: Order[]) {
  let item = new OrderModel(data);
  for (item of archived) void item;
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
  await item.delete();
}

export async function loopHead(data: Data, archived: Order[], fresh: boolean) {
  for (let item of archived) {
    if (fresh) item = new OrderModel(data);
    // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
    await item.delete();
  }
}

export async function compound(data: Data, read: boolean) {
  let item: Order | undefined;
  if (read) item = new OrderModel(data);
  item ??= new ArchivedModel(data);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
  await item.delete();
}

// Only OrderModel items, but the write runs in another function: by rule, the codemod does not follow it.
export async function inClosure(data: Data) {
  let item = new OrderModel(data);
  const later = () => {
    item = new OrderModel(data);
  };
  later();
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
  await item.delete();
}

const M = OrderModel;
export async function shadowed(data: Data) {
  let item = new M(data);
  {
    const M = ArchivedModel;
    item = new M(data);
  }
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
  await item.delete();
}

export async function defaulted(keys: {id: string}[]) {
  const [item = new ArchivedModel({id: 'x', status: 'open', total: 0})] = await OrderModel.batchGet(keys);
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
  await item.delete();
}

// A helper typed as the model's item may still read another table.
declare const Helped: typeof OrderModel & {
  safeGet(key: {id: string}): Promise<Order & {note?: string}>;
  latest(id: string): Promise<Order>;
};
export async function helpers(id: string) {
  const safe = await Helped.safeGet({id});
  // TODO(dynamodb-orm): save(): only new M(...).save() and x.save() on a const x = new M(...) or x = await M.get(...) of the same function, with M a const or an import, are converted: use M.create(item, {overwrite: true}), plus keepCreatedAt: true for an item that was read
  await safe.save();
  const latest = await Helped.latest(id);
  // TODO(dynamodb-orm): save(): only new M(...).save() and x.save() on a const x = new M(...) or x = await M.get(...) of the same function, with M a const or an import, are converted: use M.create(item, {overwrite: true}), plus keepCreatedAt: true for an item that was read
  await latest.save();
  const found = await Helped.safeGet({id});
  // TODO(dynamodb-orm): delete(): only x.delete() on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to M.delete(x)
  await found.delete();
}

declare const vi: {spyOn(target: object, member: string): unknown};
export async function spied(id: string) {
  const found = await Helped.safeGet({id});
  // TODO(dynamodb-orm): spyOn(x, 'save'): only a spy on an item that its declaration and each plain x = … of the same function make with new M(…) or read with M.get, query, scan or batchGet, with one model M, a const or an import, is converted, to spyOn(M, 'create')
  vi.spyOn(found, 'save');
}

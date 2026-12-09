import {createOrderModel, InvoiceModel, type Order, OrderModel} from '#models';

// Each value below is not an item read from the model's table, though a model read it.
const ArchivedModel = createOrderModel();

// A model whose get reads another table.
export async function overridden(key: {id: string}) {
  const M = Object.assign(OrderModel, {get: (k: {id: string}) => ArchivedModel.get(k)});
  const item = await M.get(key);
  await item.save();
  const other = await M.get(key);
  await other.delete();
}

// A local binding named undefined is not the absent value.
export async function shadowedUndefined(key: {id: string}) {
  // oxlint-disable-next-line no-shadow-restricted-names
  const undefined = await ArchivedModel.get(key);
  const item = (await OrderModel.get(key)) ?? undefined;
  await item.delete();
}

// A field of an item, through a pattern.
export async function destructured(id: string) {
  const {customer} = await InvoiceModel.get({id});
  await customer.delete();
  return customer.withDefaults();
}

export async function loopPattern() {
  for (const {customer} of await InvoiceModel.scan().exec()) await customer.delete();
}

export async function nestedPattern() {
  const [{customer: c2}] = await InvoiceModel.scan().exec();
  await c2.delete();
}

// An item cast to a list.
export async function castToList(id: string) {
  const [child] = (await OrderModel.get({id})) as unknown as Order[];
  await child.delete();
}

// A field of an item, through an element access.
export async function indexed(id: string) {
  const c = (await InvoiceModel.get({id}))['customer'];
  await c.delete();
  await (await InvoiceModel.get({id}))['customer'].delete();
  await (await InvoiceModel.query('id').eq(id).exec())[0]['customer'].delete();
}

// A field of an item named like a query member.
export async function member(id: string) {
  await (await InvoiceModel.get({id})).transaction.delete();
}

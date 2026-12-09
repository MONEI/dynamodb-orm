// This lib's side of the local-mode fixture. FIXTURE_INJECT makes it differ: in a nested update (`nested`), in what
// its write-back stores (`cross`: the old side refuses to write it back), or in the consumer's own method (`consumer`).
import {model} from '../../../src/index.js';
import {docsModel, emptyModel, inject, notesOptions, notesSchema} from './schemas.js';

export const Notes = model('notes', notesSchema, notesOptions);
export const Docs = docsModel(
  inject === 'cross' ? ['a', 'b'] : ['a'],
  inject === 'consumer' ? 'renamed-x' : 'renamed'
);
export const Empty = emptyModel();

if (inject === 'nested') {
  const update = Docs.update.bind(Docs) as (...args: unknown[]) => Promise<unknown>;
  Object.assign(Docs, {
    update: (key: unknown, changes: Record<string, unknown>, options: unknown) =>
      update(
        key,
        Object.fromEntries(
          Object.entries(changes).map(([k, v]) => [k, k.includes('.') ? `${String(v)}-x` : v])
        ),
        options
      )
  });
}
if (inject === 'cross') {
  const create = Docs.create.bind(Docs) as (...args: unknown[]) => Promise<unknown>;
  Object.assign(Docs, {
    create: (item: Record<string, unknown>, options: unknown) =>
      create({...item, kind: 'b'}, options)
  });
}

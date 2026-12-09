// The old side of the local-mode fixture: the dynamoose 4.2.0 model of old-dynamoose.ts, and two models of this lib
// (EQUIVALENCE_ALLOW_LIB_OLD_SIDE). FIXTURE_INJECT=oldTypeError makes the old side throw a built-in JS error;
// FIXTURE_INJECT=pairing adds models that pair with nothing.
import {model} from '../../../src/index.js';
import {docsModel, emptyModel, inject, notesSchema, replace} from './schemas.js';

export {Notes} from './old-dynamoose.js';
export const Docs = docsModel(['a'], 'renamed');
export const Empty = emptyModel();
// A second name of the same model is one model.
export const DocsAlias = Docs;

if (inject === 'oldTypeError')
  replace(Docs, 'update', (update) => (key, changes, options) => {
    if (changes.$REMOVE?.includes('code')) throw new TypeError('injected');
    return update(key, changes, options);
  });

// A second model of the docs table on this side, and a table no lib model names.
export const DocsAgain = inject === 'pairing' ? docsModel(['a'], 'renamed') : undefined;
export const OldOnly =
  inject === 'pairing' ? model('oldonly', notesSchema, {hashKey: 'id'}) : undefined;

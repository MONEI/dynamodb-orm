// The old side of the local-mode fixture: one dynamoose 4.2.0 model, and two models of this lib.
import {dynamoose} from './instance.js';
import {docsModel, emptyModel} from './schemas.js';

export const Notes = dynamoose.model(
  'notes',
  new dynamoose.Schema({
    id: {type: String, hashKey: true},
    title: String,
    count: Number,
    tags: {type: Set, schema: [String]},
    owner: {type: String, index: {name: 'byOwner'}}
  })
);
export const Docs = docsModel(['a'], 'renamed');
export const Empty = emptyModel();
// A second name of the same model is one model.
export const DocsAlias = Docs;

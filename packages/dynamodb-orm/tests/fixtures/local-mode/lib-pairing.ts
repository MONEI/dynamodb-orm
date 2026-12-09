// This lib's side of the pairing run: lib-models.ts and a table no old-side model names.
import {model} from '../../../src/index.js';
import {notesSchema} from './schemas.js';

export * from './lib-models.js';
export const LibOnly = model('libonly', notesSchema, {hashKey: 'id'});

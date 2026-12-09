// An audit models module read in export-name order: two tables no one created yet, then a readable one.
import {z} from 'zod';
import {model, setDefaults} from '../../../src/index.js';

setDefaults({prefix: `${process.env.PROJECT}-${process.env.STAGE}-`});
export const First = model('late', z.object({id: z.string()}), {hashKey: 'id'});
export const Second = model('slow', z.object({id: z.string(), n: z.number()}), {hashKey: 'id'});
export const Third = model('big', z.object({id: z.number(), blob: z.string()}), {hashKey: 'id'});

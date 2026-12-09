// An audit models module with a readable table and a table no one created.
import {z} from 'zod';
import {model, setDefaults} from '../../../src/index.js';

setDefaults({prefix: `${process.env.PROJECT}-${process.env.STAGE}-`});
export const Absent = model('absent', z.object({id: z.string()}), {hashKey: 'id'});
export const Present = model('big', z.object({id: z.number(), blob: z.string()}), {hashKey: 'id'});

// An audit models module of one table that the test scans in many segments.
import {z} from 'zod';
import {model, setDefaults} from '../../../src/index.js';

setDefaults({prefix: `${process.env.PROJECT}-${process.env.STAGE}-`});
export const Resume = model('resume', z.object({id: z.string(), n: z.number().max(19)}), {
  hashKey: 'id'
});

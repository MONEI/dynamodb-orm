// An audit models module whose table no one created.
import {z} from 'zod';
import {model, setDefaults} from '../../../src/index.js';

setDefaults({prefix: `${process.env.PROJECT}-${process.env.STAGE}-`});
export const Absent = model('absent', z.object({id: z.string()}), {hashKey: 'id'});

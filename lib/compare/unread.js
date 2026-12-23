import { isPlainObject } from '../check/format/shape.js';

const ABSENT = '!absent';
const EXCEPTION = /^![\p{L}_][\p{L}\p{N}_]*(?:`\d+)?$/u;

// ReadPath writes a throw as `!` and the exception's type name, unescaped, so a real string of that shape reads as one
export function holdsThrew(value) {
  if (Array.isArray(value)) return value.some(holdsThrew);
  if (isPlainObject(value)) return Object.values(value).some(holdsThrew);
  return typeof value === 'string' && value !== ABSENT && EXCEPTION.test(value);
}

export const THREW = Symbol('a read that threw');
export const readable = (value) => (value === ABSENT ? undefined : holdsThrew(value) ? THREW : value);

export const declaresReads = (step) => isPlainObject(step) && (step.read !== undefined || step.waitFor !== undefined || step.command === 'simulate_input');

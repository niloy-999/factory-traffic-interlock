import { badRequest } from '../app/errors.ts';

export type Rule =
  | { k: 's'; min?: number; max?: number; re?: RegExp; en?: readonly string[]; opt?: boolean }
  | { k: 'n'; int?: boolean; min?: number; max?: number; opt?: boolean }
  | { k: 'b'; opt?: boolean }
  | { k: 'o'; f: Record<string, Rule>; opt?: boolean }
  | { k: 'a'; of: Rule; min?: number; max?: number; opt?: boolean };

export const str = (o: Omit<Extract<Rule, { k: 's' }>, 'k'> = {}): Rule => ({ k: 's', ...o });
export const num = (o: Omit<Extract<Rule, { k: 'n' }>, 'k'> = {}): Rule => ({ k: 'n', ...o });
export const bool = (opt = false): Rule => ({ k: 'b', opt });
export const obj = (f: Record<string, Rule>, opt = false): Rule => ({ k: 'o', f, opt });
export const arr = (of: Rule, o: { min?: number; max?: number; opt?: boolean } = {}): Rule => ({ k: 'a', of, ...o });

function check(rule: Rule, v: unknown, path: string, issues: string[]): unknown {
  switch (rule.k) {
    case 's':
      if (typeof v !== 'string') { issues.push(`${path}: must be a string`); return undefined; }
      if (rule.min !== undefined && v.length < rule.min) issues.push(`${path}: must be at least ${rule.min} characters`);
      if (rule.max !== undefined && v.length > rule.max) issues.push(`${path}: must be at most ${rule.max} characters`);
      if (rule.re && !rule.re.test(v)) issues.push(`${path}: has an invalid format`);
      if (rule.en && !rule.en.includes(v)) issues.push(`${path}: must be one of ${rule.en.join(', ')}`);
      return v;
    case 'n':
      if (typeof v !== 'number' || !Number.isFinite(v)) { issues.push(`${path}: must be a number`); return undefined; }
      if (rule.int && !Number.isSafeInteger(v)) issues.push(`${path}: must be an integer`);
      if (rule.min !== undefined && v < rule.min) issues.push(`${path}: must be >= ${rule.min}`);
      if (rule.max !== undefined && v > rule.max) issues.push(`${path}: must be <= ${rule.max}`);
      return v;
    case 'b':
      if (typeof v !== 'boolean') { issues.push(`${path}: must be a boolean`); return undefined; }
      return v;
    case 'a': {
      if (!Array.isArray(v)) { issues.push(`${path}: must be an array`); return undefined; }
      if (rule.min !== undefined && v.length < rule.min) issues.push(`${path}: needs at least ${rule.min} items`);
      if (rule.max !== undefined && v.length > rule.max) issues.push(`${path}: allows at most ${rule.max} items`);
      return v.map((x, i) => check(rule.of, x, `${path}[${i}]`, issues));
    }
    case 'o': {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) { issues.push(`${path}: must be an object`); return undefined; }
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v)) if (!(key in rule.f)) issues.push(`${path}.${key}: unknown field`); // strict: no mass assignment
      for (const [key, r] of Object.entries(rule.f)) {
        const val = (v as Record<string, unknown>)[key];
        if (val === undefined || val === null) {
          if (!r.opt) issues.push(`${path}.${key}: is required`);
          continue;
        }
        out[key] = check(r, val, `${path}.${key}`, issues);
      }
      return out;
    }
  }
}

/** Validate and sanitize a JSON body. Unknown fields are rejected. */
export function parse<T>(rule: Rule, value: unknown): T {
  const issues: string[] = [];
  const out = check(rule, value, 'body', issues);
  if (issues.length) throw badRequest('request validation failed', issues);
  return out as T;
}

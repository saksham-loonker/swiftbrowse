// SPDX-License-Identifier: Apache-2.0
/**
 * schema.js — Declarative extraction: describe the data, get JSON back.
 *
 * A schema maps output keys to fields. The whole schema runs inside the page
 * in one evaluation, on Chromium and Firefox alike, so extracting a product
 * grid costs one round trip instead of one per value.
 *
 *     {
 *       title: 'h1',                         // text of the first match
 *       next: 'a.next @href',                // an attribute or property
 *       tags: '.tag []',                     // every match, as a list
 *       price: { selector: '.price', type: 'number' },
 *       inStock: { selector: '.in-stock', type: 'boolean' },   // present?
 *       sku: { selector: '.meta', pattern: 'SKU: (\\w+)' },    // first group
 *       items: {                             // a list of records
 *         selector: 'li.product', all: true,
 *         fields: { name: '.name', url: 'a @href', price: { selector: '.price', type: 'number' } },
 *       },
 *     }
 *
 * Text is whitespace-collapsed. A missing value is null (or the field's
 * `default`); `all` fields return [] when nothing matches. `url` resolves
 * against the document, `number` understands "$1,299.99" and "1.299,99 €".
 */

/** @typedef {'string'|'number'|'integer'|'boolean'|'url'|'html'} FieldType */

/**
 * @typedef {object} FieldSpec
 * @property {string} [selector] - CSS selector, relative to the enclosing record; omitted = the record itself
 * @property {string} [attr] - property or attribute to read (default: visible text)
 * @property {boolean} [all] - every match, as a list
 * @property {FieldType} [type] - conversion (default 'string')
 * @property {string} [pattern] - regex; the first capture group (or whole match) becomes the value
 * @property {string} [flags] - regex flags
 * @property {Schema} [fields] - nested record schema, read from each match
 * @property {any} [default] - value when nothing matches
 */

/** @typedef {{ [key: string]: string | FieldSpec | [string] | [FieldSpec] }} Schema */

/**
 * @typedef {object} CompiledField
 * @property {string|null} selector
 * @property {string} attr
 * @property {boolean} all
 * @property {FieldType} type
 * @property {string|null} pattern
 * @property {string} flags
 * @property {CompiledSchema|null} fields
 * @property {any} default
 */

/** @typedef {{ [key: string]: CompiledField }} CompiledSchema */

const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'url', 'html']);
const FIELD_KEYS = new Set(['selector', 'attr', 'all', 'type', 'pattern', 'flags', 'fields', 'default']);
const MAX_DEPTH = 8;

/**
 * Validate a schema and expand its shorthands, so errors surface in Node with
 * the field's path instead of as an opaque in-page exception.
 * @param {Schema} schema
 * @param {string} [path]
 * @param {number} [depth]
 * @returns {CompiledSchema}
 */
export function compileSchema(schema, path = '', depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new TypeError(`schema${path ? ` at ${path}` : ''} must be an object of fields`);
  }
  if (depth > MAX_DEPTH) throw new TypeError(`schema nests deeper than ${MAX_DEPTH} levels at ${path}`);
  const keys = Object.keys(schema);
  if (!keys.length) throw new TypeError(`schema${path ? ` at ${path}` : ''} has no fields`);
  /** @type {CompiledSchema} */
  const out = {};
  for (const key of keys) out[key] = compileField(schema[key], path ? `${path}.${key}` : key, depth);
  return out;
}

/**
 * @param {any} spec
 * @param {string} path
 * @param {number} depth
 * @returns {CompiledField}
 */
function compileField(spec, path, depth) {
  let all = false;
  if (Array.isArray(spec)) {
    if (spec.length !== 1) throw new TypeError(`${path}: a list field is written [field], with exactly one entry`);
    all = true;
    spec = spec[0];
  }
  if (typeof spec === 'string') spec = parseShorthand(spec, path);
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError(`${path}: a field is a selector string or an object`);
  }
  for (const k of Object.keys(spec)) {
    if (!FIELD_KEYS.has(k)) throw new TypeError(`${path}: unknown field option "${k}" (allowed: ${[...FIELD_KEYS].join(', ')})`);
  }
  const type = spec.type ?? 'string';
  if (!TYPES.has(type)) throw new TypeError(`${path}: type must be one of ${[...TYPES].join(', ')}`);
  if (spec.selector != null && (typeof spec.selector !== 'string' || !spec.selector.trim())) {
    throw new TypeError(`${path}: selector must be a non-empty string`);
  }
  if (spec.attr != null && (typeof spec.attr !== 'string' || !spec.attr)) throw new TypeError(`${path}: attr must be a non-empty string`);
  if (spec.pattern != null) {
    try { new RegExp(spec.pattern, spec.flags ?? ''); } catch (err) {
      throw new TypeError(`${path}: invalid pattern: ${/** @type {Error} */ (err).message}`);
    }
  }
  if (spec.fields != null && (type !== 'string' || spec.attr != null || spec.pattern != null)) {
    throw new TypeError(`${path}: a field with nested fields cannot also set type, attr or pattern`);
  }
  if (spec.selector == null && spec.fields == null && spec.attr == null && type !== 'html') {
    throw new TypeError(`${path}: needs a selector (or attr/fields to read the enclosing record)`);
  }
  return {
    selector: spec.selector?.trim() ?? null,
    attr: spec.attr ?? 'innerText',
    all: all || !!spec.all,
    type,
    pattern: spec.pattern ?? null,
    flags: (spec.flags ?? '').replace(/g/g, ''),
    fields: spec.fields != null ? compileSchema(spec.fields, path, depth + 1) : null,
    default: spec.default ?? null,
  };
}

/**
 * 'a.next @href []' → { selector: 'a.next', attr: 'href', all: true }.
 * '@href' alone reads the enclosing record.
 * @param {string} s
 * @param {string} path
 * @returns {FieldSpec}
 */
export function parseShorthand(s, path = 'field') {
  let rest = s.trim();
  /** @type {FieldSpec} */
  const spec = {};
  if (/\s\[\]$/.test(rest) || rest === '[]') { spec.all = true; rest = rest.replace(/\s*\[\]$/, ''); }
  const at = /(?:^|\s)@([\w:-]+)$/.exec(rest);
  if (at) { spec.attr = at[1]; rest = rest.slice(0, at.index).trim(); }
  if (rest) spec.selector = rest;
  if (!spec.selector && !spec.attr) throw new TypeError(`${path}: "${s}" names no selector or attribute`);
  return spec;
}

/**
 * In-page runner. Self-contained: serialized with toString() and evaluated in
 * the page with the compiled schema as its only argument.
 * @param {CompiledSchema} schema
 * @returns {any}
 */
/* c8 ignore start */
export function runSchemaInPage(schema) {
  const clean = (/** @type {string} */ s) => s.replace(/\s+/g, ' ').trim();
  const toNumber = (/** @type {string} */ s) => {
    let t = s.replace(/[^\d.,\-]/g, '');
    const comma = t.lastIndexOf(','), dot = t.lastIndexOf('.');
    if (comma > -1 && dot > -1) t = comma > dot ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
    else if (comma > -1) t = /^-?\d{1,3}(,\d{3})+$/.test(t) ? t.replace(/,/g, '') : t.replace(',', '.');
    const n = parseFloat(t);
    return Number.isFinite(n) ? n : null;
  };
  const query = (/** @type {any} */ scope, /** @type {any} */ f, /** @type {string} */ key) => {
    try {
      if (!f.selector) return f.all ? [scope] : scope;
      return f.all ? Array.from(scope.querySelectorAll(f.selector)) : scope.querySelector(f.selector);
    } catch (err) {
      throw new Error(`scrape: invalid selector for "${key}": ${f.selector}`);
    }
  };
  const read = (/** @type {any} */ el, /** @type {any} */ f) => {
    if (f.fields) return record(el, f.fields);
    let raw;
    if (f.type === 'html') raw = el.innerHTML;
    else if (f.attr === 'innerText') raw = el.innerText ?? el.textContent;
    else {
      const prop = el[f.attr];
      raw = ['string', 'number', 'boolean'].includes(typeof prop) ? String(prop) : el.getAttribute(f.attr);
    }
    if (raw == null) return null;
    let s = f.type === 'html' ? String(raw).trim() : clean(String(raw));
    if (f.pattern) {
      const m = new RegExp(f.pattern, f.flags).exec(s);
      if (!m) return null;
      s = m[1] ?? m[0];
    }
    switch (f.type) {
      case 'number': return toNumber(s);
      case 'integer': { const n = toNumber(s); return n == null ? null : Math.trunc(n); }
      case 'url': try { return s ? new URL(s, document.baseURI).href : null; } catch { return null; }
      default: return s;
    }
  };
  const record = (/** @type {any} */ scope, /** @type {any} */ fields) => {
    /** @type {Record<string, any>} */
    const out = {};
    for (const key of Object.keys(fields)) {
      const f = fields[key];
      if (f.type === 'boolean') {
        const hit = query(scope, { ...f, all: false }, key);
        out[key] = !!hit;
        continue;
      }
      if (f.all) {
        out[key] = query(scope, f, key).map((/** @type {any} */ el) => read(el, f)).filter((/** @type {any} */ v) => v != null);
      } else {
        const el = query(scope, f, key);
        const v = el ? read(el, f) : null;
        out[key] = v ?? f.default;
      }
    }
    return out;
  };
  return record(document, schema);
}
/* c8 ignore stop */

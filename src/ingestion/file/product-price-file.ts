/** KAVYO_PRODUCT_PRICE_V1: pure CSV parsing and record validation.
 * File rows are a retail product with one store-specific price observation.
 * A blank product_id means this is an explicitly identified new product.
 */
import { createHash } from 'node:crypto';
import { classifyGroceryScope } from '../scope/grocery-scope.js';

export const FILE_COLUMNS = [
  'source_record_id', 'data_type', 'product_id', 'external_product_key',
  'product_name', 'brand', 'quantity_value', 'quantity_unit', 'barcode',
  'store_id', 'regular_price', 'sale_price', 'observed_at', 'source_url',
] as const;
export type ProductPriceRow = Record<(typeof FILE_COLUMNS)[number], string>;
export type CheckedRow = ProductPriceRow & {
  rowNumber: number;
  regularCents: number | null;
  saleCents: number | null;
  observedIso: string;
  quantity: string;
};
export type ValidationResult = { rows: CheckedRow[]; errors: string[] };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const key = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/;
const units = new Set(['g', 'kg', 'ml', 'l', 'each', 'pk', 'lb', 'oz']);

/** RFC 4180-style quoted CSV including quoted newlines and escaped double quotes. */
export function parseCsv(text: string): string[][] {
  const result: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  let afterQuote = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"' && src[i + 1] === '"') { value += '"'; i++; }
      else if (ch === '"') { quoted = false; afterQuote = true; }
      else value += ch;
      continue;
    }
    if (afterQuote && ch !== ',' && ch !== '\r' && ch !== '\n') {
      throw new Error('Unexpected character after CSV closing quote');
    }
    if (ch === ',' || ch === '\n' || ch === '\r') {
      row.push(value);
      value = '';
      afterQuote = false;
      if (ch !== ',') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        if (row.some(x => x !== '')) result.push(row);
        row = [];
      }
    } else if (ch === '"' && value === '') {
      quoted = true;
    } else if (ch === '"') {
      throw new Error('Unexpected quote in unquoted CSV field');
    } else { value += ch; }
  }
  if (quoted) throw new Error('Unterminated quoted CSV field');
  if (afterQuote || value !== '' || row.length) {
    row.push(value);
    if (row.some(x => x !== '')) result.push(row);
  }
  return result;
}

export function cents(value: string): number | null {
  if (!value) return null;
  // Currency is CAD; reject floats with more than two decimals.
  if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,2})?$/.test(value)) throw new Error('invalid CAD amount');
  const [whole, fraction = ''] = value.split('.');
  const n = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (n <= 0 || !Number.isSafeInteger(n)) throw new Error('CAD price must be positive');
  return n;
}
export function fileSha256(bytes: Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

export function validateProductPriceCsv(content: string): ValidationResult {
  const records = parseCsv(content);
  const errors: string[] = [];
  if (!records.length) return { rows: [], errors: ['CSV is empty'] };
  const header = records[0];
  if (new Set(header).size !== header.length || header.length !== FILE_COLUMNS.length ||
      FILE_COLUMNS.some((name, i) => header[i] !== name)) {
    return { rows: [], errors: [`Header must match: ${FILE_COLUMNS.join(',')}`] };
  }
  const rows: CheckedRow[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < records.length; i++) {
    const line = i + 1;
    const values = records[i];
    if (values.length !== FILE_COLUMNS.length) { errors.push(`Row ${line}: wrong column count`); continue; }
    const obj = Object.fromEntries(FILE_COLUMNS.map((field, n) => [field, values[n].trim()])) as ProductPriceRow;
    const problems: string[] = [];
    if (!key.test(obj.source_record_id)) problems.push('source_record_id must be a stable 1-120 character key');
    if (seen.has(obj.source_record_id)) problems.push('duplicate source_record_id in this file');
    seen.add(obj.source_record_id);
    if (!['REAL', 'SYNTHETIC'].includes(obj.data_type)) problems.push('data_type must be REAL or SYNTHETIC');
    if (obj.product_id && !uuid.test(obj.product_id)) problems.push('invalid product_id UUID');
    if (!obj.product_id && !key.test(obj.external_product_key)) problems.push('new products require stable external_product_key');
    if (!obj.product_name || obj.product_name.length > 500) problems.push('product_name required (max 500)');
    if (!obj.brand && !obj.product_id) problems.push('brand required for new canonical products');
    if (obj.brand.length > 500) problems.push('brand exceeds 500 characters');
    if (!/^\d+(?:\.\d{1,3})?$/.test(obj.quantity_value) || Number(obj.quantity_value) <= 0) problems.push('invalid quantity_value');
    if (!units.has(obj.quantity_unit.toLowerCase())) problems.push('unsupported quantity_unit');
    if (obj.barcode && (!/^\d{8,14}$/.test(obj.barcode))) problems.push('barcode must be 8-14 digits or blank');
    if (!uuid.test(obj.store_id)) problems.push('store_id must be an existing UUID');
    let regular: number | null = null;
    let sale: number | null = null;
    try { regular = cents(obj.regular_price); sale = cents(obj.sale_price); } catch (e) { problems.push(String(e)); }
    if (regular === null && sale === null) problems.push('one price required');
    if (regular !== null && sale !== null && sale > regular) problems.push('sale_price exceeds regular_price');
    const observed = new Date(obj.observed_at);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(obj.observed_at) || Number.isNaN(observed.getTime())) problems.push('observed_at requires ISO UTC timestamp');
    else if (observed.getTime() > Date.now() + 60000) problems.push('observed_at is in the future');
    if (obj.data_type === 'REAL' && (!/^https:\/\//.test(obj.source_url) || obj.source_url.length > 1000)) problems.push('REAL price requires HTTPS source_url');
    if (obj.data_type === 'SYNTHETIC' && obj.source_url) problems.push('SYNTHETIC source_url must be blank');
    if (!obj.product_id) {
      const scope = classifyGroceryScope({ name: obj.product_name, brand: obj.brand });
      if (scope.status !== 'IN_SCOPE') problems.push(`new product scope: ${scope.status}/${scope.reason}`);
    }
    if (problems.length) { errors.push(`Row ${line}: ${problems.join('; ')}`); continue; }
    rows.push({ ...obj, rowNumber: line, regularCents: regular, saleCents: sale,
      observedIso: observed.toISOString(), quantity: obj.quantity_value });
  }
  if (!rows.length && !errors.length) errors.push('No data rows');
  if (new Set(rows.map(r => r.data_type)).size > 1) errors.push('REAL and SYNTHETIC rows must be in separate import files');
  return { rows, errors };
}

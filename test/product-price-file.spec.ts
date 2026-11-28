import { describe, expect, it } from 'vitest';
import { FILE_COLUMNS, parseCsv, cents, validateProductPriceCsv } from '../src/ingestion/file/product-price-file.js';
const base = [
  'DEMO-RICE-001-A','SYNTHETIC','','DEMO-RICE-001','Kavyo Demo Rice Variety 001','Kavyo Demo',
  '500','g','','00000000-0000-4000-8000-000000000001','3.49','','2026-11-28T18:00:00Z','',
];
const csv = (...rows: string[][]) => [FILE_COLUMNS.join(','),...rows.map(row=>row.join(','))].join('\n');
describe('KAVYO_PRODUCT_PRICE_V1 validation', () => {
  it('parses quoted commas, escaped quotes, and newlines', () => {
    expect(parseCsv('a,b\n"one, two","quoted ""value"""\n'))
      .toEqual([['a','b'],['one, two','quoted "value"']]);
  });
  it('calculates exact cents',()=>{ expect(cents('2.50')).toBe(250);expect(cents('0.99')).toBe(99); });
  it('rejects precision beyond two cents',()=>{expect(()=>cents('1.234')).toThrow();});
  it('validates a synthetic grocery row',()=>{
    const out=validateProductPriceCsv(csv(base));
    expect(out.errors).toEqual([]); expect(out.rows).toHaveLength(1);
  });
  it('rejects repeated identity',()=>{
    const out=validateProductPriceCsv(csv(base,base));
    expect(out.errors.join(' ')).toContain('duplicate source_record_id');
  });
  it('rejects missing real source URL',()=>{
    const real=[...base];real[1]='REAL';
    expect(validateProductPriceCsv(csv(real)).errors.join(' ')).toContain('requires HTTPS source_url');
  });
  it('does not accept a fabricated future timestamp',()=>{
    const row=[...base];row[12]='2099-01-01T00:00:00Z';
    expect(validateProductPriceCsv(csv(row)).errors.join(' ')).toContain('future');
  });
  it('rejects missing prices',()=>{
    const row=[...base];row[10]='';
    expect(validateProductPriceCsv(csv(row)).errors.join(' ')).toContain('one price required');
  });
});

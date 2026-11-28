/** KAVYO_PRODUCT_PRICE_V1 importer. Default mode is entirely read-only.
 * Only approved local, non-authoritative databases can be written.
 * Run: npx tsx scripts/import-product-price-file.ts --file=data/imports/demo.csv
 * Write: npx tsx scripts/import-product-price-file.ts --file=... --write --backup-confirmed
 */
import 'dotenv/config';
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { FILE_COLUMNS, fileSha256, validateProductPriceCsv, type CheckedRow } from '../src/ingestion/file/product-price-file.js';
import { classifyGroceryScope } from '../src/ingestion/scope/grocery-scope.js';

const args = process.argv.slice(2);
const fileFlag = args.find(a => a.startsWith('--file='));
const reportFlag = args.find(a => a.startsWith('--report='));
const write = args.includes('--write');
const allowed = args.every(a => ['--write','--backup-confirmed'].includes(a) || a.startsWith('--file=') || a.startsWith('--report='));
if (!allowed || !fileFlag || !fileFlag.slice(7)) throw Error('Usage: --file=<csv> [--report=<json>] [--write --backup-confirmed]');
if (write && !args.includes('--backup-confirmed')) throw Error('SAFETY STOP: --write requires --backup-confirmed');
if (!write && args.includes('--backup-confirmed')) throw Error('--backup-confirmed is only for write mode');
const file = resolve(fileFlag.slice(7));
if (!existsSync(file)) throw Error(`Input file not found: ${file}`);
const bytes = readFileSync(file);
const hash = fileSha256(bytes);
const validated = validateProductPriceCsv(bytes.toString('utf8'));
if (validated.errors.length) { console.error(validated.errors.slice(0,80).join('\n')); throw Error(`${validated.errors.length} CSV validation error(s); no database changes`); }
const rows = validated.rows;
const dataType = rows[0].data_type;
const sourceName = dataType === 'SYNTHETIC' ? 'KAVYO_FILE_DEMO' : 'KAVYO_FILE_REAL';
const sourceRef = `KAVYO_PRODUCT_PRICE_V1:${hash}`;
const rawUrl = process.env.DATABASE_URL;
if (!rawUrl) throw Error('DATABASE_URL not set');
const url = new URL(rawUrl);
const approved = new Set(['kavyo_file_ingestion_test']);
const dbName = decodeURIComponent(url.pathname.slice(1));
if (!['localhost','127.0.0.1'].includes(url.hostname) || !approved.has(dbName) || !['postgres:','postgresql:'].includes(url.protocol)) {
  throw Error('SAFETY STOP: file importer supports only the dedicated local database: kavyo_file_ingestion_test');
}
const client = new pg.Client({ connectionString: rawUrl });
const q = (sql: string, values: unknown[] = []) => client.query(sql, values);
const report = {
  format: 'KAVYO_PRODUCT_PRICE_V1', mode: write ? 'WRITE' : 'DRY_RUN', file,
  sha256: hash, sourceName, rows: rows.length, db: dbName,
  productsCreated: 0, productsReused: 0, observationsCreated: 0, observationsAlreadyImported: 0,
  reviewRequired: [] as string[], completed: false,
};
const error = (row: CheckedRow, message: string): never => { throw Error(`CSV row ${row.rowNumber} (${row.source_record_id}): ${message}`); };
const priceString = (c: number | null) => c === null ? null : (c / 100).toFixed(2);
const productCatalogKey = (key: string) => `${sourceName}:${key}`;

async function main() {
  await client.connect();
  let tx = false;
  try {
    const identity = await q('SELECT current_database() AS db, current_schema() AS schema');
    if (identity.rows[0]?.db !== dbName || identity.rows[0]?.schema !== 'public') throw Error('SAFETY STOP: DB/schema identity mismatch');
    if (write) {
      await q('BEGIN'); tx = true;
      // Same source may not be concurrently imported by two processes.
      await q('SELECT pg_advisory_xact_lock(hashtext($1))', [`kavyo-file-import:${sourceName}`]);
    }
    const priorSource = await q('SELECT id FROM source_systems WHERE name=$1', [sourceName]);
    let sourceId: string | null = priorSource.rows[0]?.id ?? null;
    if (write && !sourceId) {
      const created = await q('INSERT INTO source_systems (id,name,source_type,license_info,is_active,created_at,updated_at) VALUES ($1,$2,$3,$4,true,now(),now()) RETURNING id',
        [randomUUID(), sourceName, 'FILE_IMPORT', dataType === 'SYNTHETIC' ? 'SIMULATED DEMONSTRATION DATA — NOT REAL PRICES' : 'SOURCE-BACKED FILE; STORE VALIDATION REQUIRED']);
      sourceId = created.rows[0].id;
    }
    const stores = new Map<string,{retailerId:string,name:string}>();
    for (const r of (await q('SELECT s.id,s.retailer_id,r.name FROM stores s JOIN retailers r ON r.id=s.retailer_id WHERE s.is_active=true AND r.is_active=true')).rows) {
      stores.set(r.id, { retailerId:r.retailer_id, name:r.name });
    }
    let batchId: string | null = null;
    if (write) {
      const found = await q('SELECT id FROM ingest_batches WHERE source_system_id=$1 AND source_reference=$2 ORDER BY started_at LIMIT 1', [sourceId, sourceRef]);
      batchId = found.rows[0]?.id ?? null;
      if (!batchId) {
        batchId = randomUUID();
        await q(`INSERT INTO ingest_batches (id,source_system_id,status,started_at,source_reference,records_read,records_inserted,records_rejected,records_updated)
          VALUES ($1,$2,'PROCESSING',now(),$3,$4,0,0,0)`, [batchId, sourceId, sourceRef, rows.length]);
      }
    }
    const cache = new Map<string,string>();
    // Include existing-product ids and external keys in a single identity decision.
    for (const row of rows) {
      if (!stores.has(row.store_id)) error(row, 'store_id does not refer to an active store/retailer');
      let productId: string;
      if (row.product_id) {
        const found = await q('SELECT id,product_name,brand,quantity_value,quantity_unit FROM products WHERE id=$1 AND is_active=true', [row.product_id]);
        if (found.rowCount !== 1) error(row, 'product_id does not exist or is inactive');
        const product = found.rows[0];
        const equal = (a: unknown,b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
        if (!equal(product.product_name,row.product_name) || !equal(product.brand,row.brand) ||
            Number(product.quantity_value) !== Number(row.quantity_value) || !equal(product.quantity_unit,row.quantity_unit)) {
          error(row,'existing product name/brand/quantity mismatch: use exact catalogue attributes');
        }
        productId = product.id;
        report.productsReused++;
      } else {
        const catalogKey = productCatalogKey(row.external_product_key);
        if (cache.has(catalogKey)) productId = cache.get(catalogKey)!;
        else {
          const found = await q('SELECT id,product_name,brand,quantity_value,quantity_unit FROM products WHERE catalog_key=$1', [catalogKey]);
          if (found.rowCount) {
            const product = found.rows[0];
            if (product.product_name !== row.product_name || product.brand !== row.brand ||
                Number(product.quantity_value) !== Number(row.quantity_value) || product.quantity_unit.toLowerCase() !== row.quantity_unit.toLowerCase()) {
              error(row, 'external_product_key already identifies different product attributes');
            }
            productId = product.id;
            report.productsReused++;
          } else {
            // Prevent accidental second canonical identities for an existing name/brand/size.
            const collisions = await q(`SELECT id FROM products WHERE lower(product_name)=lower($1) AND
              lower(coalesce(brand,''))=lower($2) AND quantity_value=$3::numeric AND lower(quantity_unit)=lower($4) LIMIT 2`,
              [row.product_name,row.brand,row.quantity_value,row.quantity_unit]);
            if (collisions.rowCount) error(row,'candidate already exists by name+brand+size; use its existing product_id');
            const scope = classifyGroceryScope({name:row.product_name,brand:row.brand});
            if (scope.status !== 'IN_SCOPE') error(row,`product not approved by scope classifier: ${scope.reason}`);
            productId = randomUUID();
            report.productsCreated++;
            if (write) {
              await q(`INSERT INTO products (id,catalog_key,product_name,brand,barcode,quantity_value,quantity_unit,quantity_text,categories,is_active,created_at,updated_at)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,true,now(),now())`,
                [productId,catalogKey,row.product_name,row.brand,row.barcode||null,row.quantity_value,row.quantity_unit,`${row.quantity_value} ${row.quantity_unit}`,scope.category]);
              await q(`INSERT INTO product_evidence (id,product_id,source_system_id,source_record_id,evidence_type,verified,captured_at,raw_payload)
                VALUES ($1,$2,$3,$4,'CANONICAL_IDENTITY',false,now(),$5::jsonb)`,
                [randomUUID(),productId,sourceId,`PRODUCT:${row.external_product_key}`,JSON.stringify({format:'KAVYO_PRODUCT_PRICE_V1',sourceFileHash:hash,synthetic:dataType==='SYNTHETIC',sourceUrl:row.source_url||null})]);
            }
          }
          cache.set(catalogKey,productId);
        }
      }
      // Preserve sourceRecordId globally within source type, not just file hash.
      // Idempotency: repeated imports do not insert a second observation.
      const foundObservation = sourceId ? await q(`SELECT product_id,store_id,regular_price,sale_price,observed_at FROM price_observations
        WHERE source_system_id=$1 AND source_record_id=$2`, [sourceId,row.source_record_id]) : {rows:[],rowCount:0};
      if (foundObservation.rowCount) {
        if (foundObservation.rowCount !== 1) error(row,'conflicting multiple observations for source_record_id');
        const old = foundObservation.rows[0];
        const priceEq = (a: unknown,b: string|null) => a===null? b===null : Number(a).toFixed(2)===b;
        if (old.product_id!==productId || old.store_id!==row.store_id ||
            !priceEq(old.regular_price,priceString(row.regularCents)) ||
            !priceEq(old.sale_price,priceString(row.saleCents)) ||
            new Date(old.observed_at).toISOString()!==row.observedIso) {
          error(row,'source_record_id already used for conflicting observation — no overwrite allowed');
        }
        report.observationsAlreadyImported++;
      } else {
        report.observationsCreated++;
        if (write) await q(`INSERT INTO price_observations
          (id,product_id,store_id,source_system_id,ingest_batch_id,regular_price,sale_price,currency,observed_at,source_record_id,created_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'CAD',$8,$9,now())`,
          [randomUUID(),productId,row.store_id,sourceId,batchId,priceString(row.regularCents),priceString(row.saleCents),row.observedIso,row.source_record_id]);
      }
    }
    if (write) {
      await q(`UPDATE ingest_batches SET status='COMPLETED',completed_at=now(),records_read=$2,records_inserted=$3,records_rejected=0
        WHERE id=$1`,[batchId,rows.length,report.observationsCreated]);
      await q('COMMIT'); tx = false;
    }
    report.completed=true;
    console.log(JSON.stringify(report,null,2));
    if (reportFlag) {
      const output=resolve(reportFlag.slice(9));
      mkdirSync(dirname(output),{recursive:true});
      writeFileSync(output,JSON.stringify(report,null,2)+'\n','utf8');
    }
  } catch (e) {
    if (tx) await q('ROLLBACK');
    throw e;
  } finally { await client.end(); }
}
main().catch(e=>{ console.error(`FILE IMPORT FAILED: ${String(e)}`); process.exitCode=1; });

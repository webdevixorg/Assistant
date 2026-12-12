import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';

const { Client } = pg;

// Load .env.local
const envPath = path.resolve(process.cwd(), '.env.local');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Missing DATABASE_URL in .env.local');
  process.exit(1);
}

const schemaSql = fs.readFileSync(
  path.resolve(process.cwd(), 'neon', '01_schema_views_rpc.sql'),
  'utf8'
);
const seedSql = fs.readFileSync(
  path.resolve(process.cwd(), 'neon', '02_seed_data.sql'),
  'utf8'
);

async function main() {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  console.log('Connected to Neon Postgres.');

  try {
    console.log('1. Applying schema, indexes, views, and PL/pgSQL functions...');
    await client.query(schemaSql);
    console.log('   ✓ Schema & functions applied.');

    console.log('2. Seeding all 6 tables (174 receipts, 590 products, 725 SKUs, 2,021 line items)...');
    await client.query(seedSql);
    console.log('   ✓ Seed data & refresh_all_rollups() applied.');

    console.log('\n3. Verifying Neon Postgres state:');
    const counts = await client.query(`
      SELECT 'ai_crud_guide' AS tbl, COUNT(*)::INT AS rows FROM public.ai_crud_guide
      UNION ALL SELECT 'store_summary', COUNT(*)::INT FROM public.store_summary
      UNION ALL SELECT 'receipt_log', COUNT(*)::INT FROM public.receipt_log
      UNION ALL SELECT 'unified_product_catalog', COUNT(*)::INT FROM public.unified_product_catalog
      UNION ALL SELECT 'product_catalog', COUNT(*)::INT FROM public.product_catalog
      UNION ALL SELECT 'itemized_transactions', COUNT(*)::INT FROM public.itemized_transactions
      UNION ALL SELECT 'pantry_utilization_overrides', COUNT(*)::INT FROM public.pantry_utilization_overrides
      UNION ALL SELECT 'vw_smart_shopping_list', COUNT(*)::INT FROM public.vw_smart_shopping_list
    `);
    for (const r of counts.rows) {
      console.log(`   - ${r.tbl}: ${r.rows}`);
    }

    const recon = await client.query(`
      SELECT
        (SELECT ROUND(SUM(net_paid_lkr), 2) FROM public.store_summary) AS store_summary_net,
        (SELECT ROUND(SUM(net_paid), 2) FROM public.receipt_log) AS receipt_log_net,
        (SELECT ROUND(SUM(net_amount_lkr), 2) FROM public.itemized_transactions) AS itemized_net,
        (SELECT ROUND(SUM(forecast_30d_spend), 2) FROM public.unified_product_catalog) AS forecast_30d_lkr
    `);
    console.log('\n4. 3-Way Financial Reconciliation (LKR):', recon.rows[0]);

    const sav = await client.query('SELECT * FROM public.vw_store_savings_analysis ORDER BY store_brand');
    console.log('\n5. Store Savings Analysis:');
    for (const r of sav.rows) {
      console.log(`   - ${r.store_brand}: ${r.total_visits} visits | Net LKR ${r.total_net_paid} | Saved LKR ${r.total_savings} (${r.effective_discount_pct}%)`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});

/**
 * Run the CAC calculation on a separate connection while the PATP calculation runs.
 * Intermediate tables are copied back into the pipeline session as JSON text,
 * so numeric values keep their exact digits.
 */
import pg from 'pg'
import { createScopedOkx } from './collect-okx.mjs'
import { collectCacAll } from './collect-cac-all.mjs'

export const CAC_SHARED_TABLES = [
  't_cac_latest',
  't_cac_b',
  't_cac_ba_done',
  't_cac_ba_sk',
  't_cac_ba_po',
  't_cac_gr_match',
  't_cac_fa_match',
]

const CAC_INDEXES = {
  t_cac_b: ['sk'],
  t_cac_ba_done: ['ba'],
  t_cac_ba_sk: ['ba', 'sk'],
  t_cac_ba_po: ['ba', 'po'],
  t_cac_gr_match: ['id', 'ba'],
  t_cac_fa_match: ['id', 'ba'],
}

export async function runCacInParallel({ connectionString, timeoutMs, numRe, opts }) {
  const client = new pg.Client({ connectionString, statement_timeout: timeoutMs })
  await client.connect()
  try {
    await client.query(`set statement_timeout = ${Math.max(1, Number(timeoutMs) || 600000)}`)
    await client.query('set lock_timeout = 2000')
    await client.query("set work_mem = '256MB'")
    await client.query('set jit = off')
    await client.query(`
      create temp table t_scope_po as
      select po_number po from transaction_po
      where sync_source = 'fusion' and po_number is not null
      union
      select po_number from transaction_po
      where sync_source = 'sap-fusion' and po_number is not null;
      create index on t_scope_po (po);
      analyze t_scope_po;

      create temp table t_tp_idr as
      select distinct on (t.po_number, t.line_subline)
        t.po_number po, t.line_subline li, t.net_price::numeric np
      from transaction_po t
      join t_scope_po sp on sp.po = t.po_number
      where upper(trim(coalesce(t.currency,''))) = 'IDR'
        and t.net_price ~ ${numRe}
      order by t.po_number, t.line_subline, t.created_at desc, t.id desc;
      create index on t_tp_idr (po, li);
    `)
    await createScopedOkx(client, { scopeTable: 't_scope_po', prefix: 't' })
    const rows = await collectCacAll(client, opts)
    const tables = {}
    for (const name of CAC_SHARED_TABLES) {
      const cols = await client.query(`
        select a.attname, format_type(a.atttypid, a.atttypmod) as "type"
        from pg_attribute a
        where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped
        order by a.attnum
      `, [name])
      const data = await client.query(`select coalesce(json_agg(t), '[]'::json)::text payload from ${name} t`)
      tables[name] = {
        columns: cols.rows.map((r) => ({ name: r.attname, type: r.type })),
        payload: data.rows[0].payload,
      }
    }
    return { rows, tables }
  } finally {
    await client.end().catch(() => {})
  }
}

export async function importCacTables(client, tables) {
  for (const name of CAC_SHARED_TABLES) {
    const table = tables[name]
    if (!table) throw new Error(`Missing CAC table ${name}`)
    const definition = table.columns.map((c) => `"${c.name}" ${c.type}`).join(', ')
    await client.query(`drop table if exists ${name}`)
    await client.query(`create temp table ${name} (${definition})`)
    await client.query(`
      insert into ${name}
      select * from json_populate_recordset(null::${name}, $1::json)
    `, [table.payload])
    for (const col of CAC_INDEXES[name] || []) {
      await client.query(`create index on ${name} (${col})`)
    }
    await client.query(`analyze ${name}`)
  }
}

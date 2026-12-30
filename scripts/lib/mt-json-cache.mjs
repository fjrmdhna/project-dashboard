/**
 * Local cache of master-tracker JSON fields used by the snapshot.
 *
 * sitelist_mt.content_column is large, so reading it for every key is slow.
 * The cache keeps scope_category and mos_af together with the row version (xmin).
 * Every run compares the cached xmin with the current xmin inside the database.
 * Rows that changed, or are new, are read again from content_column.
 * The values therefore stay equal to the current JSON.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CACHE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.cache')
const CACHE_FILE = join(CACHE_DIR, 'sitelist-mt-json.json')

function readCache() {
  if (!existsSync(CACHE_FILE)) return new Map()
  try {
    const data = JSON.parse(readFileSync(CACHE_FILE, 'utf8'))
    if (!Array.isArray(data?.rows)) return new Map()
    return new Map(data.rows.map((r) => [r[0], r]))
  } catch {
    return new Map()
  }
}

function writeCache(cache) {
  mkdirSync(CACHE_DIR, { recursive: true })
  const tmp = `${CACHE_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, rows: [...cache.values()] }))
  try {
    renameSync(tmp, CACHE_FILE)
  } catch {
    writeFileSync(CACHE_FILE, readFileSync(tmp))
  }
}

/**
 * Create temp table `tableName` (system_key, scope_category, mos_af) for the keys in `keysSql`.
 * `keysSql` must return one column named system_key.
 */
export async function prepareMasterTrackerJson(client, { keysSql, tableName, log = () => {} }) {
  const t0 = Date.now()
  const cache = readCache()

  await client.query(`
    drop table if exists ${tableName}_keys;
    create temp table ${tableName}_keys as
    select distinct system_key from (${keysSql}) k where system_key is not null and system_key <> '';
    create index on ${tableName}_keys (system_key);

    drop table if exists ${tableName}_cache;
    create temp table ${tableName}_cache (
      system_key text,
      xv text,
      scope_category text,
      mos_af text
    );
  `)

  const keysDone = Date.now()

  // Repeated text values are sent once as a dictionary so the upload is smaller.
  const scopeDict = new Map()
  const mosDict = new Map()
  const idOf = (dict, value) => {
    if (value === null || value === undefined) return null
    if (!dict.has(value)) dict.set(value, dict.size + 1)
    return dict.get(value)
  }
  const keys = []
  const versions = []
  const scopeIds = []
  const mosIds = []
  for (const row of cache.values()) {
    keys.push(row[0])
    versions.push(row[1])
    scopeIds.push(idOf(scopeDict, row[2]))
    mosIds.push(idOf(mosDict, row[3]))
  }
  if (keys.length) {
    const scopeValues = [...scopeDict.keys()]
    const mosValues = [...mosDict.keys()]
    await client.query(`
      insert into ${tableName}_cache (system_key, xv, scope_category, mos_af)
      select u.system_key, u.xv, sd.val, md.val
      from unnest($1::text[], $2::text[], $3::int[], $4::int[]) u(system_key, xv, scope_id, mos_id)
      left join unnest($5::text[]) with ordinality sd(val, id) on sd.id = u.scope_id
      left join unnest($6::text[]) with ordinality md(val, id) on md.id = u.mos_id
    `, [keys, versions, scopeIds, mosIds, scopeValues, mosValues])
  }
  await client.query(`
    create index on ${tableName}_cache (system_key);
    analyze ${tableName}_cache;
    analyze ${tableName}_keys;
  `)
  const uploaded = Date.now()

  // Single scan of sitelist_mt (xmin only, NEVER touches TOASTed content_column).
  await client.query(`
    drop table if exists ${tableName}_chk;
    create temp table ${tableName}_chk as
    select sm.system_key, sm.xmin::text xv,
      c.scope_category, c.mos_af,
      (c.system_key is null or c.xv is distinct from sm.xmin::text) as is_dirty
    from sitelist_mt sm
    join ${tableName}_keys k on k.system_key = sm.system_key
    left join ${tableName}_cache c on c.system_key = sm.system_key;
    create index on ${tableName}_chk (system_key) where is_dirty;
  `)
  const dirtyDone = Date.now()

  const changed = await client.query(`
    select sm.system_key, chk.xv,
      nullif(btrim(sm.content_column -> 0 ->> 'scope_category'), '') scope_category,
      sm.content_column -> 0 ->> 'mos_af' mos_af
    from ${tableName}_chk chk
    join sitelist_mt sm on sm.system_key = chk.system_key
    where chk.is_dirty
  `)
  const fetchDone = Date.now()

  // Materialize clean rows strictly from temp table (zero second scan of sitelist_mt).
  await client.query(`
    drop table if exists ${tableName};
    create temp table ${tableName} as
    select system_key, scope_category, mos_af
    from ${tableName}_chk
    where not is_dirty;
  `)
  const matDone = Date.now()

  if (changed.rows.length) {
    await client.query(`
      insert into ${tableName} (system_key, scope_category, mos_af)
      select * from unnest($1::text[], $2::text[], $3::text[])
    `, [
      changed.rows.map((r) => r.system_key),
      changed.rows.map((r) => r.scope_category),
      changed.rows.map((r) => r.mos_af),
    ])
    for (const r of changed.rows) {
      cache.set(r.system_key, [r.system_key, r.xv, r.scope_category, r.mos_af])
    }
    writeCache(cache)
  }
  const writeDone = Date.now()
  await client.query(`
    create index on ${tableName} (system_key);
    analyze ${tableName};
  `)
  log(
    `master tracker JSON cache: ${keys.length} cached, ${changed.rows.length} refreshed, ` +
    `keys ${keysDone - t0} ms, upload ${uploaded - keysDone} ms, dirty ${dirtyDone - uploaded} ms, ` +
    `fetch ${fetchDone - dirtyDone} ms, mat ${matDone - fetchDone} ms, write ${writeDone - matDone} ms, ` +
    `total ${Date.now() - t0} ms`,
  )
}

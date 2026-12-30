/**
 * Page 2 Netgear MPS Approved status, via temp tables.
 * The single CTE timed out: netgear_mps_approved_rows has no system_key index.
 * Latest export is taken per current MPS line through (transaction_id, po, material_line_item).
 *
 * @param {import('pg').PoolClient} client
 * @param {{
 *   scopePoSql: string,
 *   numRe: string,
 *   zeroQtySql: string,
 *   dt: (expr: string) => string,
 *   log?: (msg: string) => void,
 * }} opts
 */
import { createScopedOkx } from './collect-okx.mjs'
import { normalizeErrorSql } from './error-normalize.mjs'

export async function collectNetgearMpsApprovedRows(client, opts) {
  const { scopePoSql, numRe, zeroQtySql, dt, log = () => {}, onErrorRows } = opts
  const t0 = Date.now()
  const step = async (name, fn) => {
    const t = Date.now()
    await fn()
    log(`netgearMpsApproved/${name}: ${Date.now() - t} ms`)
  }

  await step('scope', async () => {
    await client.query(`
      drop table if exists ng_scope_po;
      drop table if exists ng_tx;
      drop table if exists ng_okx;
      drop table if exists ng_m;
      drop table if exists ng_b;
      drop table if exists ng_sk;
      drop table if exists ng_fa;
      drop table if exists ng_line;
      drop table if exists ng_latest;
      drop table if exists ng_failed;
      drop table if exists ng_standing;

      create temp table ng_scope_po as
      select po from (${scopePoSql}) s(po);
      create index on ng_scope_po (po);
      analyze ng_scope_po;
    `)
    await createScopedOkx(client, { scopeTable: 'ng_scope_po', prefix: 'ng' })
  })

  await step('fa', async () => {
    await client.query(`
      create temp table ng_m as
      select t.mps_transaction_id,
        max(nullif(t.vendor_code, '')) vc,
        ${dt('greatest(max(t.created_date), max(okx.ut))')} d
      from mps_transaction t
      join ng_okx okx on okx.transaction_id = t.mps_transaction_id
      group by 1;
      create index on ng_m (mps_transaction_id);

      create temp table ng_b as
      select distinct on (t.mps_transaction_id) t.mps_transaction_id, t.status_approval
      from mps_transaction t
      join ng_m m on m.mps_transaction_id = t.mps_transaction_id
      order by t.mps_transaction_id, t.id desc;
      create index on ng_b (mps_transaction_id);

      create temp table ng_sk as
      select distinct on (p.system_key) p.system_key, p.transaction_id
      from mapping_systemkey_po p
      join ng_okx okx on okx.transaction_id = p.transaction_id
      where p.system_key is not null and p.system_key <> ''
      order by p.system_key, p.update_time desc nulls last, p.transaction_id desc;
      create index on ng_sk (system_key);

      create temp table ng_fa as
      select sk.system_key sk, m.vc v, m.d d, sk.transaction_id
      from ng_sk sk
      join ng_b b on b.mps_transaction_id = sk.transaction_id
      join ng_m m on m.mps_transaction_id = sk.transaction_id
      left join mps_status ms on ms.id = b.status_approval
      where coalesce(ms.name, 'Status ' || b.status_approval) = 'MPS Fully Approved'
        and exists (
          select 1 from mapping_systemkey_po p
          where p.system_key = sk.system_key
            and p.transaction_id = sk.transaction_id
            and p.quanty_mapping ~ ${numRe}
        );
      create index on ng_fa (sk);
    `)
  })

  await step('line', async () => {
    await client.query(`
      create temp table ng_line as
      select f.sk, p.transaction_id, p.po, p.material_line_item li, p.status_id
      from ng_fa f
      join mapping_systemkey_po p
        on p.system_key = f.sk and p.transaction_id = f.transaction_id
      where not ${zeroQtySql};
      create index on ng_line (transaction_id, po, li);
      create index on ng_line (sk);
    `)
  })

  await step('latest', async () => {
    await client.query(`
      create temp table ng_hit as
      select r.system_key sk, r.transaction_id, r.po, r.material_line_item li,
        r.ack_status, r.ack_reason, r.upload_log_id, r.superseded_at, r.exported_at, r.id
      from ng_line l
      join netgear_mps_approved_rows r
        on r.transaction_id = l.transaction_id
       and r.po = l.po
       and r.material_line_item = l.li
       and r.system_key = l.sk;
      analyze ng_hit;

      create temp table ng_latest_one as
      select distinct on (h.sk, h.transaction_id, h.po, h.li)
        h.sk, h.transaction_id, h.po, h.li,
        h.ack_status, h.ack_reason, h.upload_log_id, h.superseded_at, h.id as row_id,
        (coalesce(u.file_name, '') ilike 'backfill%') as is_backfill
      from ng_hit h
      left join netgear_upload_logs u on u.id = h.upload_log_id
      order by h.sk, h.transaction_id, h.po, h.li, h.exported_at desc nulls last, h.id desc;
      create index on ng_latest_one (sk, transaction_id, po, li);

      -- Keep one latest row per current MPS line, including duplicate line keys.
      create temp table ng_latest as
      select l.sk, l.transaction_id, l.po, l.li,
        o.ack_status, o.ack_reason, o.upload_log_id, o.superseded_at, o.is_backfill, o.row_id
      from ng_line l
      join ng_latest_one o
        on o.sk = l.sk
       and o.transaction_id = l.transaction_id
       and o.po = l.po
       and o.li = l.li;
      create index on ng_latest (sk, transaction_id, po, li);

      create temp table ng_failed as
      select distinct upload_log_id, transaction_id
      from netgear_mps_approved_rows
      where ack_status = 'false';
      create index on ng_failed (upload_log_id, transaction_id);

      create temp table ng_standing as
      select l.*
      from ng_latest l
      where l.superseded_at is null
        and not exists (
          select 1 from ng_failed f
          where f.upload_log_id = l.upload_log_id
            and f.transaction_id = l.transaction_id
        );
      create index on ng_standing (sk, transaction_id, po, li);
      analyze ng_fa;
      analyze ng_line;
      analyze ng_latest;
      analyze ng_standing;
    `)
  })

  const { rows } = await client.query(`
    with line_st as (
      select l.sk,
        (l.status_id = 7 or s.sk is not null or e.sk is not null) as eligible,
        (s.sk is not null and not s.is_backfill) as sent,
        (s.sk is not null and s.is_backfill) as backfill,
        lower(coalesce(s.ack_status, e.ack_status, '')) as ack,
        (e.sk is not null and lower(coalesce(e.ack_status, '')) in ('false', 'f', '0', 'error')) as last_err
      from ng_line l
      left join ng_standing s
        on s.sk = l.sk and s.transaction_id = l.transaction_id and s.po = l.po and s.li = l.li
      left join ng_latest e
        on e.sk = l.sk and e.transaction_id = l.transaction_id and e.po = l.po and e.li = l.li
    ),
    agg as (
      select sk,
        count(*) filter (where eligible) elig,
        count(*) filter (where eligible and sent) sent,
        count(*) filter (where eligible and sent and ack in ('true', 't', '1', 'success')) ok,
        count(*) filter (where eligible and (last_err or ack in ('false', 'f', '0', 'error'))) err,
        count(*) filter (where backfill) bf
      from line_st
      group by sk
    )
    select f.v, st.s, f.d, sm.project_type::text p, count(*)::int n
    from ng_fa f
    left join agg a on a.sk = f.sk
    left join sitelist_mt sm on sm.system_key = f.sk
    cross join lateral (
      select case
        when coalesce(a.elig, 0) = 0 then 'Blocked: No sendable line'
        when a.sent = a.elig and a.err > 0 and a.ok > 0 then 'Partial ACK'
        when a.sent = a.elig and a.err > 0 then 'ACK Error'
        when a.sent = a.elig and a.ok = a.sent then 'ACK Success'
        when a.sent = a.elig then 'Waiting ACK'
        when a.sent > 0 then 'Partial Sent'
        when a.err > 0 then 'ACK Error'
        when coalesce(a.bf, 0) > 0 then 'Backfill (no ACK expected)'
        else 'Not Sent'
      end s
    ) st
    group by 1, 2, 3, 4
  `)
  if (typeof onErrorRows === 'function') {
    const tErr = Date.now()
    const { rows: errRows } = await client.query(`
      with line_st as (
        select l.sk,
          (l.status_id = 7 or s.sk is not null or e.sk is not null) as eligible,
          (s.sk is not null and not s.is_backfill) as sent,
          (s.sk is not null and s.is_backfill) as backfill,
          lower(coalesce(s.ack_status, e.ack_status, '')) as ack,
          (e.sk is not null and lower(coalesce(e.ack_status, '')) in ('false', 'f', '0', 'error')) as last_err,
          coalesce(s.ack_reason, e.ack_reason) as ack_reason
        from ng_line l
        left join ng_standing s
          on s.sk = l.sk and s.transaction_id = l.transaction_id and s.po = l.po and s.li = l.li
        left join ng_latest e
          on e.sk = l.sk and e.transaction_id = l.transaction_id and e.po = l.po and e.li = l.li
      ),
      agg as (
        select sk,
          count(*) filter (where eligible) elig,
          count(*) filter (where eligible and sent) sent,
          count(*) filter (where eligible and sent and ack in ('true', 't', '1', 'success')) ok,
          count(*) filter (where eligible and (last_err or ack in ('false', 'f', '0', 'error'))) err
        from line_st
        group by sk
      ),
      sk_st as (
        select f.sk, f.v, f.d, sm.project_type::text p,
          case
            when coalesce(a.elig, 0) = 0 then null
            when a.sent = a.elig and a.err > 0 and a.ok > 0 then 'Partial ACK'
            when a.sent = a.elig and a.err > 0 then 'ACK Error'
            when a.sent = a.elig then null
            when a.sent > 0 then null
            when a.err > 0 then 'ACK Error'
            else null
          end ss
        from ng_fa f
        left join agg a on a.sk = f.sk
        left join sitelist_mt sm on sm.system_key = f.sk
      ),
      sk_err as (
        select distinct ss.sk, ss.v, ss.ss, ss.d, ss.p,
          ${normalizeErrorSql('ls.ack_reason')} as s
        from sk_st ss
        join line_st ls on ls.sk = ss.sk
        where ss.ss is not null
          and ls.eligible
          and (ls.last_err or ls.ack in ('false', 'f', '0', 'error'))
      )
      select v, ss, s, d, p, count(*)::int n
      from sk_err
      group by 1, 2, 3, 4, 5
    `)
    onErrorRows(errRows)
    log(`netgearMpsApproved/errors: ${Date.now() - tErr} ms, rows=${errRows.length}`)
  }
  log(`netgearMpsApproved/total: ${Date.now() - t0} ms, rows=${rows.length}`)
  return rows
}

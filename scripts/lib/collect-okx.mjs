/**
 * Transactions that touch a scoped PO and have no mapping row on an out-of-scope PO.
 * Same takeout rule as the nested NOT EXISTS, using hash joins instead of one lookup per transaction.
 *
 * @param {import('pg').PoolClient} client
 * @param {{ scopeTable: string, prefix: string }} opts
 */
export async function createScopedOkx(client, { scopeTable, prefix }) {
  const tx = `${prefix}_tx`
  const map = `${prefix}_tx_po`
  const bad = `${prefix}_bad_tx`
  const okx = `${prefix}_okx`
  await client.query(`
    drop table if exists ${okx};
    drop table if exists ${bad};
    drop table if exists ${map};
    drop table if exists ${tx};

    create temp table ${tx} as
    select p.transaction_id, max(p.update_time) ut
    from mapping_systemkey_po p
    join ${scopeTable} sp on sp.po = p.po
    where p.transaction_id is not null
    group by 1;
    create index on ${tx} (transaction_id);
    analyze ${tx};

    create temp table ${map} as
    select p.transaction_id, p.po
    from mapping_systemkey_po p
    join ${tx} t on t.transaction_id = p.transaction_id
    where p.po is not null;
    analyze ${map};

    create temp table ${bad} as
    select distinct m.transaction_id
    from ${map} m
    where not exists (select 1 from ${scopeTable} sp where sp.po = m.po);
    create index on ${bad} (transaction_id);

    create temp table ${okx} as
    select t.transaction_id, t.ut
    from ${tx} t
    where not exists (select 1 from ${bad} b where b.transaction_id = t.transaction_id);
    create index on ${okx} (transaction_id);
    analyze ${okx};
  `)
}

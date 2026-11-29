// Privacy core (task 26): generic helpers that discover user-linked tables
// from the catalog instead of hard-coding names, so every table added by
// other tasks (registrations, questions, trips, …) is covered automatically.
// - exportUserData: JSON dump of all rows of one user, per table.
// - deleteUser:    transactional erasure — dependent rows are deleted or
//                  anonymized (questions/messages authors become a shared
//                  "deleted user" placeholder so the event record survives),
//                  the account itself is replaced by deleted-<id>@invalid.
// - purgeRetention: per-event purge of content older than retention_days
//                  after the event end.
// - audit:         append-only audit_log writer (best effort — never throws).
import { hashSecret } from './auth.js';

// Raw IPs are never stored: like session ids, only an HMAC reaches the DB.
export function hashIp(ip) {
  return hashSecret(`ip:${String(ip ?? '')}`);
}

const IDENT = (name) => `"${String(name).replace(/"/g, '""')}"`;

// Every single-column FK in schema `public` that references users (id):
// [{ table_name, column_name, not_null }]. Runs against a pool or a
// transaction client — both expose .query.
export async function userFkColumns(db) {
  const { rows } = await db.query(
    `select c.relname as table_name, a.attname as column_name, a.attnotnull as not_null
       from pg_constraint con
       join pg_class c on c.oid = con.conrelid
       join pg_namespace n on n.oid = c.relnamespace
       join unnest(con.conkey) with ordinality as k (attnum, ord) on true
       join unnest(con.confkey) with ordinality as fk (attnum, ord) on fk.ord = k.ord
       join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
       join pg_attribute fa on fa.attrelid = con.confrelid and fa.attnum = fk.attnum
      where con.contype = 'f'
        and n.nspname = 'public'
        and c.relkind = 'r'
        and con.confrelid = 'users'::regclass
        and fa.attname = 'id'
      order by c.relname, a.attname`
  );
  return rows;
}

// Appends to the audit log. Never throws — a broken audit sink must not take
// a user request down with it (failures are logged for operators).
export async function audit(db, { actorId = null, action, target = null, ip = null, meta = {} } = {}) {
  try {
    await db.query(
      `insert into audit_log (actor_id, action, target, ip_hash, meta)
       values ($1, $2, $3, $4, $5::jsonb)`,
      [actorId, String(action), target == null ? null : String(target), ip == null ? null : hashIp(ip), JSON.stringify(meta ?? {})]
    );
  } catch (err) {
    console.error('[evvy] audit insert failed:', err.message);
  }
}

// The shared "deleted user" account that question/message authors point at
// after erasure — the content stays part of the shared event record, the
// person does not. Created on first use, reused afterwards.
async function deletedUserPlaceholder(db) {
  const { rows } = await db.query(
    `insert into users (email, name, role)
     values ('deleted-user@invalid', 'Deleted user', 'attendee')
     on conflict (email) do update set name = excluded.name
     returning id, email::text as email, name`
  );
  return rows[0];
}

// JSON export of everything linked to one user: the account row plus, per
// table that references users (id), every row whose user column points at it.
export async function exportUserData(pool, userId) {
  const columns = await userFkColumns(pool);
  const byTable = new Map();
  for (const col of columns) {
    const list = byTable.get(col.table_name) ?? [];
    list.push(col);
    byTable.set(col.table_name, list);
  }
  const tables = {};
  for (const [table, cols] of byTable) {
    const where = cols.map((c) => `${IDENT(c.column_name)} = $1`).join(' or ');
    const { rows } = await pool.query(`select * from ${IDENT(table)} where ${where}`, [userId]);
    tables[table] = rows;
  }
  const { rows: [user] } = await pool.query(
    `select id, email::text as email, name, role, lang, created_at, deleted_at
       from users where id = $1`,
    [userId]
  );
  return { user: user ?? null, generated_at: new Date().toISOString(), tables };
}

// GDPR erasure inside one transaction. Returns { ok, ... } or
// { ok: false, status, error } — the route maps that to 404/409 directly.
// actorId is the person performing the erasure (the user themself for
// self-service, the admin for an executed deletion request).
export async function deleteUser(pool, userId, { ip = null, actorId = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows: [user] } = await client.query(
      'select id, email::text as email, role from users where id = $1',
      [userId]
    );
    if (!user) {
      await client.query('rollback');
      return { ok: false, status: 404, error: 'not_found' };
    }
    // The last admin can never be erased — the platform would be locked out.
    // FOR UPDATE serialises concurrent admin erasures: the second one waits,
    // then re-reads the first one's role change and is refused.
    if (user.role === 'admin') {
      const { rows: admins } = await client.query(
        `select id from users where role = 'admin' and deleted_at is null for update`
      );
      if (admins.length <= 1) {
        await client.query('rollback');
        return { ok: false, status: 409, error: 'last_admin' };
      }
    }

    const columns = await userFkColumns(client);
    const purged = {};

    // 1) Shared event record: question/message authors become the placeholder
    //    user, voter arrays lose the user id.
    const placeholder = await deletedUserPlaceholder(client);
    for (const col of columns) {
      const shared = (col.table_name === 'questions' || col.table_name === 'messages') && col.column_name === 'user_id';
      if (!shared) continue;
      const res = await client.query(
        `update ${IDENT(col.table_name)} set ${IDENT(col.column_name)} = $1 where ${IDENT(col.column_name)} = $2`,
        [placeholder.id, userId]
      );
      purged[col.table_name] = (purged[col.table_name] ?? 0) + res.rowCount;
    }
    await client.query(
      `update questions set voters = array_remove(voters, $1) where $1 = any(voters)`,
      [userId]
    );

    // 2) Every other user-linked table: nullable attribution columns are set
    //    to null (photos, issues, materials, ai_usage …), personal rows are
    //    deleted (registrations, agenda, notifications, sessions, prefs …).
    for (const col of columns) {
      if ((col.table_name === 'questions' || col.table_name === 'messages') && col.column_name === 'user_id') continue;
      if (col.table_name === 'audit_log') continue; // keep accountability; actor is anonymized, not deleted
      if (col.table_name === 'deletion_requests') continue; // closed explicitly below
      const res = col.not_null
        ? await client.query(`delete from ${IDENT(col.table_name)} where ${IDENT(col.column_name)} = $1`, [userId])
        : await client.query(`update ${IDENT(col.table_name)} set ${IDENT(col.column_name)} = null where ${IDENT(col.column_name)} = $1`, [userId]);
      if (res.rowCount) purged[col.table_name] = (purged[col.table_name] ?? 0) + res.rowCount;
    }

    // 3) Login material: sessions (via FK loop above) and any pending magic
    //    links for the old address — a stale token must not re-create the
    //    account after erasure.
    await client.query(`delete from login_tokens where email = $1`, [user.email]);

    // 4) Open deletion requests are closed by this very act.
    const requests = await client.query(
      `update deletion_requests set status = 'done', handled_at = now()
        where user_id = $1 and status = 'pending'`,
      [userId]
    );
    if (requests.rowCount) purged.deletion_requests = requests.rowCount;

    // 5) The account itself: replaced by an unreplyable address, no name,
    //    no role, soft-delete marker. The row keeps its id so audit_log
    //    entries stay referentially intact.
    const { rows: [anon] } = await client.query(
      `update users
          set email = $2, name = '', role = 'attendee', deleted_at = now()
        where id = $1
        returning id, email::text as email, deleted_at`,
      [userId, `deleted-${userId}@invalid`]
    );

    await audit(client, {
      actorId: actorId ?? userId,
      action: 'user_delete',
      target: userId,
      ip,
      meta: { purged },
    });
    await client.query('commit');
    return { ok: true, user: anon, purged };
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---- retention --------------------------------------------------------------
//
// Event end resolved from events.date ('YYYY-MM-DD') plus the latest session
// end ('HH:MM', event.js shape) — same convention as the task-20/24 pages.
export function eventEndDate(event, lastSessionEnd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(event.date ?? ''))) return null;
  const match = /^(\d{1,2}):(\d{2})/.exec(String(lastSessionEnd ?? ''));
  const time = match ? `${match[1].padStart(2, '0')}:${match[2]}:00` : '23:59:59';
  const date = new Date(`${event.date}T${time}`);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Per-event purge of registrations/checkins/messages/questions/photos older
// than retention_days, counted from the event end. dry=true only counts.
// Tables added later can be added to PURGED_TABLES without touching routes.
const PURGED_TABLES = ['registrations', 'messages', 'questions', 'photos'];

export async function purgeRetention(pool, { dry = false } = {}) {
  const { rows: events } = await pool.query(
    `select e.id, e.slug, e.date, e.retention_days,
            (select max(s."end") from sessions s where s.event_id = e.id) as last_end
       from events e`
  );
  const now = Date.now();
  const results = [];
  for (const event of events) {
    const end = eventEndDate(event, event.last_end);
    if (!end || end.getTime() > now) continue; // cannot resolve / still running
    const cutoff = new Date(now - Number(event.retention_days ?? 365) * 86_400_000);
    const counts = {};
    for (const table of PURGED_TABLES) {
      const sql = dry
        ? `select count(*)::int as n from ${IDENT(table)} where event_id = $1 and created_at < $2`
        : `with gone as (
             delete from ${IDENT(table)} where event_id = $1 and created_at < $2 returning 1
           ) select count(*)::int as n from gone`;
      const { rows: [{ n }] } = await pool.query(sql, [event.id, cutoff]);
      counts[table] = n;
    }
    // checkins hang off registrations (no event_id column of their own)
    const checkinSql = dry
      ? `select count(*)::int as n
           from checkins c join registrations r on r.id = c.registration_id
          where r.event_id = $1 and c.created_at < $2`
      : `with gone as (
           delete from checkins c
            using registrations r
            where c.registration_id = r.id and r.event_id = $1 and c.created_at < $2
           returning 1
         ) select count(*)::int as n from gone`;
    const { rows: [{ n }] } = await pool.query(checkinSql, [event.id, cutoff]);
    counts.checkins = n;
    if (Object.values(counts).some((v) => v > 0)) {
      results.push({ slug: event.slug, retention_days: event.retention_days, ...counts });
    }
  }
  return { dry, ran_at: new Date().toISOString(), purged: results };
}

// ---- per-event backup -------------------------------------------------------
//
// Every table with an event_id column, dumped as JSON. User columns (FKs to
// users) are stripped unless includeUsers — that is where emails would leak.
export async function eventTables(pool) {
  const { rows } = await pool.query(
    `select c.relname as table_name
       from pg_attribute a
       join pg_class c on c.oid = a.attrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and a.attname = 'event_id' and a.attnum > 0 and not a.attisdropped
      order by c.relname`
  );
  return rows.map((r) => r.table_name);
}

export async function buildEventBackup(pool, event, { includeUsers = false } = {}) {
  const tables = await eventTables(pool);
  const userCols = await userFkColumns(pool);
  const dump = {};
  const userIds = new Set();
  for (const table of tables) {
    const cols = userCols.filter((c) => c.table_name === table).map((c) => c.column_name);
    const { rows } = await pool.query(`select * from ${IDENT(table)} where event_id = $1`, [event.id]);
    for (const row of rows) {
      for (const col of cols) if (row[col] && !userIds.has(row[col])) userIds.add(row[col]);
      if (!includeUsers) for (const col of cols) delete row[col];
    }
    dump[table] = rows;
  }
  let users;
  if (includeUsers && userIds.size) {
    ({ rows: users } = await pool.query(
      `select id, email::text as email, name, role, created_at
         from users where id = any($1::uuid[]) order by created_at`,
      [[...userIds]]
    ));
  } else {
    users = [];
  }
  return { event, generated_at: new Date().toISOString(), tables: dump, users };
}

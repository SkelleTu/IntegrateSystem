import { localSqlite, persistLocalSqlite } from "./db.js";
import { neonPool } from "./neon-db.js";

const supabaseProject = process.env.SUPABASE_PROJECT_REF?.trim() || "iporgioruideqodqzxjo";
const supabaseKey =
  process.env.SUPABASE_SECRET_KEY?.trim() ||
  process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
  "";
const supabaseUrl = (process.env.SUPABASE_URL?.trim() || "https://" + supabaseProject + ".supabase.co").replace(/\/$/, "");
const intervalMs = Math.max(15000, Number(process.env.AURA_REPLICA_SYNC_INTERVAL_MS || 30000));
let running = false;
let lastSnapshotAt: number | null = null;
let lastSupabaseSuccessAt: number | null = null;
let lastNeonSuccessAt: number | null = null;
let lastSupabaseError: string | null = null;
let lastNeonError: string | null = null;

localSqlite.exec(`
  CREATE TABLE IF NOT EXISTS aura_replica_outbox (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    supabase_synced_at INTEGER,
    neon_synced_at INTEGER
  )
`);

type ReplicaRow = { table_name: string; row_id: string; payload: Record<string, any> };

function createSnapshot(): ReplicaRow[] {
  const tables = localSqlite.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'aura_replica_outbox'");
  const snapshot: ReplicaRow[] = [];
  for (const item of tables[0]?.values || []) {
    const table = String(item[0]);
    const safe = table.replace(/"/g, '""');
    const result = localSqlite.exec('SELECT * FROM "' + safe + '"');
    if (!result[0]) continue;
    const columns = result[0].columns.map(String);
    for (const row of result[0].values) {
      const payload: Record<string, any> = {};
      columns.forEach((column, index) => {
        const value = row[index];
        payload[column] = value instanceof Uint8Array ? Array.from(value) : value;
      });
      const id = payload.id ?? payload.sid ?? payload.slug ?? payload.username;
      if (id === null || id === undefined) continue;
      snapshot.push({ table_name: table, row_id: String(id), payload });
    }
  }
  return snapshot;
}

function persistOutbox(snapshot: ReplicaRow[]) {
  const payload = JSON.stringify(snapshot);
  const statement = localSqlite.prepare(`INSERT INTO aura_replica_outbox (id,payload,updated_at,supabase_synced_at,neon_synced_at)
    VALUES (1,?,?,NULL,NULL)
    ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,supabase_synced_at=NULL,neon_synced_at=NULL`);
  try { statement.run([payload, Date.now()]); } finally { statement.free(); }
  persistLocalSqlite();
}

function markSynced(provider: "supabase" | "neon") {
  const column = provider === "supabase" ? "supabase_synced_at" : "neon_synced_at";
  localSqlite.exec("UPDATE aura_replica_outbox SET " + column + " = " + Date.now() + " WHERE id = 1");
  persistLocalSqlite();
}

async function publishSupabase(rows: ReplicaRow[]) {
  if (!supabaseKey) throw new Error("SUPABASE_SECRET_KEY (ou SUPABASE_SERVICE_ROLE_KEY) não configurada no servidor.");
  const endpoint = supabaseUrl + "/rest/v1/rpc/aura_system_upsert_replica";
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100).map(row => ({ ...row, updated_at: new Date().toISOString() }));
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        apikey: supabaseKey,
        Authorization: "Bearer " + supabaseKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ rows: batch }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      const detail = (await response.text()).slice(0, 350);
      throw new Error("Supabase replica RPC HTTP " + response.status + ": " + detail);
    }
  }
}

async function publishNeon(rows: ReplicaRow[]) {
  if (!neonPool) throw new Error("Neon não configurado.");
  await neonPool.query(`CREATE TABLE IF NOT EXISTS public.aura_sqlite_replica_rows (
    table_name TEXT NOT NULL,row_id TEXT NOT NULL,payload JSONB NOT NULL,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY(table_name,row_id)
  )`);
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100);
    if (!batch.length) continue;
    const values: string[] = [];
    const params: any[] = [];
    for (const row of batch) {
      const n = params.length;
      values.push('($' + (n + 1) + ',$' + (n + 2) + ',$' + (n + 3) + '::jsonb,NOW())');
      params.push(row.table_name, row.row_id, JSON.stringify(row.payload));
    }
    await neonPool.query(`INSERT INTO public.aura_sqlite_replica_rows(table_name,row_id,payload,updated_at)
      VALUES ${values.join(",")}
      ON CONFLICT(table_name,row_id) DO UPDATE SET payload=EXCLUDED.payload,updated_at=NOW()`, params);
  }
}

export async function runReplicaSync() {
  if (running) return;
  running = true;
  try {
    const rows = createSnapshot();
    persistOutbox(rows);
    lastSnapshotAt = Date.now();

    if (supabaseKey) {
      try {
        await publishSupabase(rows);
        markSynced("supabase");
        lastSupabaseSuccessAt = Date.now();
        lastSupabaseError = null;
      } catch (error: any) {
        lastSupabaseError = error?.message || String(error);
        console.warn("[REPLICA] Supabase pendente:", lastSupabaseError);
      }
    } else {
      lastSupabaseError = "Credencial privilegiada do Supabase ausente; sincronização desabilitada.";
    }

    if (neonPool) {
      try {
        await publishNeon(rows);
        markSynced("neon");
        lastNeonSuccessAt = Date.now();
        lastNeonError = null;
      } catch (error: any) {
        lastNeonError = error?.message || String(error);
        console.warn("[REPLICA] Neon pendente; nova tentativa automática:", lastNeonError);
      }
    }
  } finally {
    running = false;
  }
}

export function startReplicaSyncScheduler() {
  void runReplicaSync();
  const timer = setInterval(() => { void runReplicaSync(); }, intervalMs);
  timer.unref?.();
}

export function getReplicaSyncStatus() {
  const result = localSqlite.exec("SELECT updated_at,supabase_synced_at,neon_synced_at FROM aura_replica_outbox WHERE id=1");
  const row = result[0]?.values?.[0] || [];
  return {
    intervalMs,
    supabaseConfigured: Boolean(supabaseKey),
    queuedSnapshotAt: row[0] ? Number(row[0]) : null,
    supabaseSyncedAt: row[1] ? Number(row[1]) : null,
    neonSyncedAt: row[2] ? Number(row[2]) : null,
    lastSnapshotAt,
    lastSupabaseSuccessAt,
    lastNeonSuccessAt,
    lastSupabaseError,
    lastNeonError,
    pendingSupabase: Boolean(supabaseKey && !row[1]),
    pendingNeon: Boolean(neonPool && !row[2]),
  };
}

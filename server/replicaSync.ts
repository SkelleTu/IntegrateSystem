import { randomUUID } from "node:crypto";
import { localSqlite, persistLocalSqlite, tryAcquireMaintenanceLock, releaseMaintenanceLock } from "./db.js";
import { neonPool } from "./neon-db.js";

const supabaseProject = process.env.SUPABASE_PROJECT_REF?.trim() || "iporgioruideqodqzxjo";
const supabaseKey =
  process.env.SUPABASE_SECRET_KEY?.trim() ||
  process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
  "";
const supabaseUrl = (process.env.SUPABASE_URL?.trim() || "https://" + supabaseProject + ".supabase.co").replace(/\/$/, "");
const intervalMs = Math.max(15000, Number(process.env.AURA_REPLICA_SYNC_INTERVAL_MS || 300000));
let running = false;
let lastSnapshotAt: number | null = null;
let lastSupabaseSuccessAt: number | null = null;
let lastNeonSuccessAt: number | null = null;
let lastSupabaseError: string | null = null;
let lastNeonError: string | null = null;
let neonRetryAfter = 0;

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
  const tables = localSqlite.exec(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'aura_replica_outbox' ORDER BY name"
  );
  const snapshot: ReplicaRow[] = [];
  const quote = (value: string) => '"' + value.replace(/"/g, '""') + '"';

  for (const item of tables[0]?.values || []) {
    const table = String(item[0]);
    const safe = quote(table);
    const info = localSqlite.exec("PRAGMA table_info(" + safe + ")");
    const metadata: Array<{ name: string; primaryKeyOrder: number }> = (info[0]?.values || []).map((row: any[]) => ({
      name: String(row[1]),
      primaryKeyOrder: Number(row[5] || 0),
    }));
    if (!metadata.length) continue;

    const primaryKey = metadata
      .filter(column => column.primaryKeyOrder > 0)
      .sort((a, b) => a.primaryKeyOrder - b.primaryKeyOrder)
      .map(column => column.name);
    const hasRowId = (() => {
      try {
        localSqlite.exec("SELECT rowid FROM " + safe + " LIMIT 0");
        return true;
      } catch {
        return false;
      }
    })();

    const result = localSqlite.exec(
      "SELECT " + (hasRowId && primaryKey.length === 0 ? "rowid AS __aura_replica_rowid__, " : "") +
      "* FROM " + safe
    );
    if (!result[0]) continue;
    const columns: string[] = result[0].columns.map((column: unknown) => String(column));
    for (const row of result[0].values) {
      const payload: Record<string, any> = {};
      columns.forEach((column, index) => {
        if (column === "__aura_replica_rowid__") return;
        const value = row[index];
        payload[column] = value instanceof Uint8Array ? Array.from(value) : value;
      });

      let rowId: string;
      if (primaryKey.length) {
        rowId = JSON.stringify(primaryKey.map(column => payload[column] ?? null));
      } else if (hasRowId) {
        rowId = "rowid:" + String(row[0]);
      } else {
        // WITHOUT ROWID tables must have a declared primary key; fail closed if malformed.
        throw new Error("Tabela SQLite sem chave primária nem rowid replicável: " + table);
      }
      snapshot.push({ table_name: table, row_id: rowId, payload });
    }
  }
  return snapshot;
}

function persistOutbox(snapshot: ReplicaRow[]) {
  // The outbox is a durable sync manifest, not a second copy of every business row.
  // The full snapshot stays in the bounded sync worker and is streamed in batches.
  const payload = JSON.stringify({
    version: 1,
    rowCount: snapshot.length,
    tableCount: new Set(snapshot.map(row => row.table_name)).size,
    generatedAt: Date.now(),
  });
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


async function publishSupabase(rows: ReplicaRow[], syncId: string) {
  if (!supabaseKey) throw new Error("SUPABASE_SECRET_KEY (ou SUPABASE_SERVICE_ROLE_KEY) não configurada no servidor.");
  const endpoint = supabaseUrl + "/rest/v1/rpc/aura_system_upsert_replica";
  const batchSize = 1000;
  const concurrency = 2;
  const batches: ReplicaRow[][] = [];
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    batches.push(rows.slice(offset, offset + batchSize));
  }

  const publishBatch = async (batch: ReplicaRow[]) => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            apikey: supabaseKey,
            Authorization: "Bearer " + supabaseKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            p_rows: batch.map(row => ({ ...row, updated_at: new Date().toISOString() })),
            p_sync_id: syncId,
            p_finalize: false,
          }),
          signal: AbortSignal.timeout(120000),
        });
        if (!response.ok) {
          const detail = (await response.text()).slice(0, 500);
          const error = new Error("Supabase replica RPC HTTP " + response.status + ": " + detail);
          if (response.status < 500 && response.status !== 429) throw error;
          lastError = error;
        } else {
          return;
        }
      } catch (error) {
        lastError = error;
      }
      if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 1500));
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  };

  let nextBatch = 0;
  const workers = Array.from({ length: Math.min(concurrency, batches.length) }, async () => {
    while (nextBatch < batches.length) {
      const index = nextBatch++;
      await publishBatch(batches[index]);
    }
  });
  await Promise.all(workers);

  // Finalize only after every batch has been acknowledged, so stale rows are
  // never deleted while another batch from this snapshot is still in flight.
  const finalize = await fetch(endpoint, {
    method: "POST",
    headers: {
      apikey: supabaseKey,
      Authorization: "Bearer " + supabaseKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ p_rows: [], p_sync_id: syncId, p_finalize: true }),
    signal: AbortSignal.timeout(120000),
  });
  if (!finalize.ok) {
    const detail = (await finalize.text()).slice(0, 500);
    throw new Error("Supabase replica finalize HTTP " + finalize.status + ": " + detail);
  }
}

async function publishNeon(rows: ReplicaRow[], syncId: string) {
  if (!neonPool) throw new Error("Neon não configurado.");
  await neonPool.query(`CREATE TABLE IF NOT EXISTS public.aura_sqlite_replica_rows (
    table_name TEXT NOT NULL,
    row_id TEXT NOT NULL,
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sync_id TEXT,
    PRIMARY KEY(table_name,row_id)
  )`);
  await neonPool.query(`ALTER TABLE public.aura_sqlite_replica_rows ADD COLUMN IF NOT EXISTS sync_id TEXT`);
  const batchSize = 500;
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    if (!batch.length) continue;
    const values: string[] = [];
    const params: any[] = [];
    for (const row of batch) {
      const n = params.length;
      values.push("($" + (n + 1) + ",$" + (n + 2) + ",$" + (n + 3) + "::jsonb,NOW(),$" + (n + 4) + ")");
      params.push(row.table_name, row.row_id, JSON.stringify(row.payload), syncId);
    }
    await neonPool.query(`INSERT INTO public.aura_sqlite_replica_rows
      (table_name,row_id,payload,updated_at,sync_id)
      VALUES ${values.join(",")}
      ON CONFLICT(table_name,row_id) DO UPDATE
      SET payload=EXCLUDED.payload,updated_at=NOW(),sync_id=EXCLUDED.sync_id`, params);
  }
  await neonPool.query(
    `DELETE FROM public.aura_sqlite_replica_rows WHERE sync_id IS DISTINCT FROM $1`,
    [syncId],
  );
}

export async function runReplicaSync() {
  if (running || !tryAcquireMaintenanceLock("replica-sync")) return;
  running = true;
  try {
    const rows = createSnapshot();
    const syncId = randomUUID();
    persistOutbox(rows);
    lastSnapshotAt = Date.now();

    if (supabaseKey) {
      try {
        await publishSupabase(rows, syncId);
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
        await publishNeon(rows, syncId);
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
    releaseMaintenanceLock("replica-sync");
  }
}

export function startReplicaSyncScheduler() {
  // Give the canonical Google Drive checkpoint time to finish after startup.
  // If the maintenance lock is still held, the first replica attempt must not
  // be lost for the entire five-minute interval.
  const initialTimer = setTimeout(() => { void runReplicaSync(); }, 15000);
  initialTimer.unref?.();
  const timer = setInterval(() => { void runReplicaSync(); }, intervalMs);
  timer.unref?.();
}

export function getReplicaSyncStatus() {
  const result = localSqlite.exec(
    "SELECT updated_at,supabase_synced_at,neon_synced_at FROM aura_replica_outbox WHERE id=1"
  );
  const row = result[0]?.values?.[0] || [];
  return {
    intervalMs,
    supabaseConfigured: Boolean(supabaseKey),
    neonConfigured: Boolean(neonPool),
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

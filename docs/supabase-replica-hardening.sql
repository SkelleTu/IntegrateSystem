-- Applied to Supabase project iporgioruideqodqzxjo on 2026-12-01.
-- Keep the SQLite replica private to the backend service role only.

CREATE OR REPLACE FUNCTION public.aura_system_upsert_replica(
  p_rows jsonb,
  p_sync_id text,
  p_finalize boolean DEFAULT false
)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  affected integer := 0;
BEGIN
  IF auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'service_role required' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(p_rows) <> 'array' OR NULLIF(p_sync_id, '') IS NULL THEN
    RAISE EXCEPTION 'invalid replica snapshot payload' USING ERRCODE = '22023';
  END IF;

  INSERT INTO aura_system.sqlite_replica_rows (table_name,row_id,payload,updated_at,sync_id)
  SELECT
    item->>'table_name',
    item->>'row_id',
    COALESCE(item->'payload','{}'::jsonb),
    COALESCE((item->>'updated_at')::timestamptz,now()),
    p_sync_id
  FROM jsonb_array_elements(p_rows) AS item
  WHERE NULLIF(item->>'table_name','') IS NOT NULL
    AND NULLIF(item->>'row_id','') IS NOT NULL
  ON CONFLICT (table_name,row_id)
  DO UPDATE SET
    payload=EXCLUDED.payload,
    updated_at=EXCLUDED.updated_at,
    sync_id=EXCLUDED.sync_id;

  GET DIAGNOSTICS affected = ROW_COUNT;
  IF p_finalize THEN
    DELETE FROM aura_system.sqlite_replica_rows
    WHERE sync_id IS DISTINCT FROM p_sync_id;
  END IF;
  RETURN affected;
END;
$function$;

REVOKE ALL ON FUNCTION public.aura_system_upsert_replica(jsonb,text,boolean)
  FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA aura_system TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE aura_system.sqlite_replica_rows TO service_role;
GRANT EXECUTE ON FUNCTION public.aura_system_upsert_replica(jsonb,text,boolean) TO service_role;

-- Remove the obsolete overloaded RPC to keep PostgREST resolution deterministic.
DROP FUNCTION IF EXISTS public.aura_system_upsert_replica(jsonb);

-- Lock down the abandoned legacy public replica table; current replication uses aura_system.
ALTER TABLE public.sqlite_replica_rows ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.sqlite_replica_rows FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sqlite_replica_rows TO service_role;

-- Remove anonymous and general authenticated access from legacy app tables.
-- Backend service_role remains the only runtime role with table privileges.
DO $block$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename IN (
        'sessions','users','movimentos','documentos','kyc_status','deriv_tokens',
        'trade_configurations','ai_logs','trade_operations','market_data',
        'daily_pnl','ai_recovery_strategies','sqlite_replica_rows'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', t.tablename);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO service_role', t.tablename);
  END LOOP;

  FOR t IN
    SELECT tablename
    FROM pg_tables
    WHERE schemaname = 'integrate_system'
      AND tablename IN ('_health','sqlite_replica_rows')
  LOOP
    EXECUTE format('ALTER TABLE integrate_system.%I ENABLE ROW LEVEL SECURITY', t.tablename);
    EXECUTE format('REVOKE ALL ON TABLE integrate_system.%I FROM anon, authenticated', t.tablename);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE integrate_system.%I TO service_role', t.tablename);
  END LOOP;
END;
$block$;
GRANT USAGE ON SCHEMA public, integrate_system TO service_role;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, integrate_system TO service_role;

-- Support fast cleanup of stale rows after a fully acknowledged replica snapshot.
CREATE INDEX IF NOT EXISTS sqlite_replica_rows_sync_id_idx
  ON aura_system.sqlite_replica_rows (sync_id);

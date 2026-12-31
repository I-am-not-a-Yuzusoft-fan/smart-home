-- Offline restore only. Use a different, isolated database name. Block all
-- service traffic and disable device transports before restoring the dump.
-- Run as the migration owner, with psql -X -v ON_ERROR_STOP=1
--   -v group_id=team01 -v source_db=homes -v restore_db=homes_recovery
--   -d homes_recovery -f scripts/recover_group.sql
-- No service is started. Never point the original writer at this copy.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL search_path = pg_catalog, public;

-- A mismatched database, group or concurrent client makes \gset fail, so the
-- transaction is rolled back before changing any credentials or permissions.
SELECT activation AS previous_activation FROM public.deployment_guard
 WHERE singleton AND group_id=:'group_id'
   AND current_database()=:'restore_db' AND :'source_db'<>''
   AND current_database()<>:'source_db'
   AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database()
                   AND pid<>pg_backend_pid() AND coalesce(backend_type,'client backend')='client backend')
 FOR UPDATE \gset

-- Explicitly close Agent approvals even when the backup was already paused
-- or the active channel was stable. Retain private notes and reminder times.
DO $guard$
BEGIN
 IF to_regclass('public.agent_profile') IS NOT NULL THEN
   UPDATE public.agent_profile SET revision=revision+1,
     tools=jsonb_set(tools,'{enabled}','false'), learn_from=NULL,
     pending_id=NULL, pending_until=NULL, pending_digest=NULL;
 END IF;
END;
$guard$;
UPDATE public.deployment_guard SET active_channel='paused', modified_at=clock_timestamp(),
       activation=activation+1 WHERE singleton
 RETURNING activation AS paused_activation \gset

DELETE FROM public.action_preview;
DELETE FROM public.login_session;
DELETE FROM public.guest_invite;
DELETE FROM public.app_user WHERE panel;
-- Same uppercase, 48-bit HOME-xxxx-xxxx-xxxx format as GenerateInviteToken.
WITH codes AS MATERIALIZED (
 SELECT id,upper(replace(gen_random_uuid()::text,'-','')) AS token
 FROM public.household WHERE id<>'00000000-0000-4000-8000-000000000001'
)
UPDATE public.household h
 SET invite_token='HOME-'||substr(c.token,1,4)||'-'||substr(c.token,5,4)||'-'||substr(c.token,9,4),
     updated_at=clock_timestamp()
 FROM codes c WHERE h.id=c.id;

-- A restored process cannot know whether in-flight IO took effect. Keep its
-- unique request ID and any device cooldown. Never synthesize observed state.
UPDATE public.command_log SET status='timeout',error_code='DEVICE_TIMEOUT',
       error='数据库已恢复，设备执行结果待核实，请核对实际状态。',
       completed_at=clock_timestamp(),receipt_deadline=NULL
 WHERE completed_at IS NULL AND receipt_deadline IS NOT NULL;
WITH stopped AS (
 UPDATE public.run SET status='cancelled', finished_at=clock_timestamp()
 WHERE status='running' RETURNING id
)
UPDATE public.run_step SET status='skipped',finished_at=clock_timestamp(),
       note='数据库已恢复，原场景已取消，请核对设备状态。'
 WHERE run_id IN (SELECT id FROM stopped) AND status IN ('running','pending');

COMMIT;
\echo 'Restored copy PAUSED. Activation' :previous_activation '->' :paused_activation
\echo 'Check post-backup revocations, admin transfers, policies, device ownership and secret rotations before enabling access.'
\echo 'Keep the original offline. Verify expired leases and physical states before enabling any device transport.'

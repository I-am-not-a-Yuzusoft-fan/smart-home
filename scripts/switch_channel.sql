-- Run with a deployment role, never with the application's credentials.
-- Example arguments for psql -v group_id=team01 -v target_db=homes -v from=stable -v to=paused
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='10s';
UPDATE public.deployment_guard SET active_channel=:'to',modified_at=clock_timestamp()
 WHERE current_database()=:'target_db' AND singleton AND group_id=:'group_id' AND active_channel=:'from'
   AND ((:'to'='paused' AND :'from' IN ('stable','latest'))
        OR (:'from'='paused' AND :'to' IN ('stable','latest')))
 RETURNING activation, active_channel \gset
-- \gset fails when no row was updated. The enclosing transaction aborts.
COMMIT;
\echo 'Activation' :activation 'serving state' :active_channel

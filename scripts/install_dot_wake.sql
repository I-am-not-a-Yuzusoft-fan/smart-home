-- Optional Supabase wake-up for a cold, request-billed latest revision.
-- Run as a database operator with psql -X -v ON_ERROR_STOP=1, passing
-- target_db, group_id, runtime_role and service_url (the fixed HTTPS origin).
-- Pre-provision pg_cron, pg_net, pgcrypto, Vault and the smart_home_dot_wake
-- Vault entry. Never put the shared key in this script or its arguments.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '15s';

-- \gset stops the installation if any prerequisite is missing. No grants,
-- new extensions or changes to the deployment guard are made here.
SELECT true AS wake_scope_checked
FROM public.deployment_guard g
JOIN pg_roles r ON r.rolname=:'runtime_role'
WHERE g.singleton AND current_database()=:'target_db' AND g.group_id=:'group_id'
  AND current_setting('cron.database_name')=current_database()
  AND :'service_url' ~ '^https://[a-z0-9-]+([.][a-z0-9-]+)?[.]run[.]app$'
  AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolbypassrls)
  AND NOT has_table_privilege(r.oid,'public.deployment_guard','UPDATE')
  AND NOT (has_schema_privilege(r.oid,'vault','USAGE') AND
           has_table_privilege(r.oid,'vault.decrypted_secrets','SELECT'))
  AND NOT (has_schema_privilege(r.oid,'cron','USAGE') AND
           has_table_privilege(r.oid,'cron.job','UPDATE'))
  AND has_table_privilege(r.oid,'public.agent_profile','SELECT')
  AND EXISTS (SELECT FROM vault.decrypted_secrets
              WHERE name='smart_home_dot_wake' AND decrypted_secret ~ '^[0-9a-f]{64}$')
  AND EXISTS (SELECT FROM pg_extension WHERE extname='pg_net')
  AND to_regprocedure('extensions.hmac(bytea,bytea,text)') IS NOT NULL
\gset

-- The named job is an upsert for the same database operator. Only the
-- current generation and minute are signed. No household, action or key is
-- sent to the HTTP queue. The serving revision checks all permissions again.
SELECT cron.schedule('smart-home-dot-wake-v1','* * * * *',format($job$
SELECT net.http_post(
  url := %L || '/api/internal/dot/wake',
  headers := jsonb_build_object(
    'Content-Type','application/json','X-Requested-With','fetch',
    'X-Dot-Wake',g.activation::text||'.'||encode(extensions.hmac(
      convert_to('dot-wake-v1|'||g.group_id||'|'||g.activation::text||'|'||
        floor(extract(epoch FROM statement_timestamp())/60)::bigint::text,'UTF8'),
      decode((SELECT decrypted_secret FROM vault.decrypted_secrets
              WHERE name='smart_home_dot_wake' AND decrypted_secret ~ '^[0-9a-f]{64}$'),'hex'),
      'sha256'),'hex')),
  body := '{}'::jsonb,timeout_milliseconds := 28000)
FROM public.deployment_guard g
WHERE g.singleton AND g.group_id=%L AND g.active_channel='latest'
  AND EXISTS (
    SELECT FROM public.agent_profile p
    JOIN public.app_user u ON u.id=p.owner_id AND u.household_id=p.household_id
    JOIN public.household h ON h.id=p.household_id
    CROSS JOIN LATERAL (SELECT statement_timestamp() AT TIME ZONE h.time_zone AS at_home) t
    CROSS JOIN LATERAL jsonb_array_elements(p.tools->'dotRoutines') AS r(job)
    CROSS JOIN LATERAL jsonb_array_elements(r.job->'actions') AS a(step)
    WHERE p.tools @> '{"enabled":true,"dot":true,"inventory":true,"schedule":true}'
      AND u.role='admin' AND NOT u.panel AND NOT u.access_policy @> '{"restricted":true}'
      AND r.job->>'access'=u.access_revision::text AND r.job->>'zone'=h.time_zone
      AND r.job->>'paused'='false' AND r.job->>'start'<=to_char(t.at_home,'YYYY-MM-DD')
      AND CASE r.job->>'repeat'
          WHEN 'daily' THEN true
          WHEN 'once' THEN r.job->>'date'=to_char(t.at_home,'YYYY-MM-DD')
          WHEN 'weekdays' THEN extract(isodow FROM t.at_home)<6
          WHEN 'weekends' THEN extract(isodow FROM t.at_home)>=6
          ELSE false END
      AND a.step->>'minute'=(extract(hour FROM t.at_home)*60+extract(minute FROM t.at_home))::int::text
  )
$job$, :'service_url', :'group_id')) AS wake_job_id;
COMMIT;

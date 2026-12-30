-- Run after migrations on the dedicated group database, as its owner.
-- psql -X -v group_id=team01 -v target_db=homes -v runtime_role=homes_app ...
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL lock_timeout = '5s';

-- Matching exactly one row is mandatory. Reject an unintended database,
-- a different group and privileged logins before granting table access.
SELECT r.oid AS verified_runtime_oid
  FROM pg_roles r
  JOIN pg_database d ON d.datname=current_database()
  JOIN public.deployment_guard g ON g.singleton AND g.group_id=:'group_id'
 WHERE r.rolname=:'runtime_role' AND r.rolcanlogin AND current_database()=:'target_db'
   AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
   AND NOT pg_has_role(r.oid,d.datdba,'MEMBER')
   AND NOT has_database_privilege(r.oid,d.oid,'CREATE')
   AND NOT has_schema_privilege(r.oid,'public','CREATE')
   AND NOT has_column_privilege(r.oid,'public.deployment_guard','active_channel','UPDATE')
   AND NOT has_column_privilege(r.oid,'public.deployment_guard','group_id','UPDATE')
   AND NOT has_column_privilege(r.oid,'public.deployment_guard','activation','UPDATE')
   AND NOT has_table_privilege(r.oid,'public.schema_migrations','UPDATE')
   AND NOT has_table_privilege(r.oid,'public.physical_binding_quarantine','SELECT')
   AND NOT EXISTS (SELECT FROM pg_class c WHERE c.relnamespace='public'::regnamespace
                     AND pg_has_role(r.oid,c.relowner,'MEMBER'))
 \gset
GRANT USAGE ON SCHEMA public TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
 public.app_user, public.household, public.item, public.item_type, public.corner,
 public.wall, public.opening, public.room_name, public.plan_meta, public.plan_underlay,
 public.command_log, public.capability_state, public.state_history, public.mode,
 public.run, public.run_step, public.butler_dismissed_suggestion, public.runtime_secret_config,
 public.login_session, public.guest_invite, public.request_window, public.simulation_clock, public.control_device,
 public.control_guard, public.action_preview, public.background_tick, public.household_event
 TO :"runtime_role";
GRANT INSERT, SELECT ON TABLE public.household_access_event TO :"runtime_role";
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.physical_target_key(text,jsonb), public.guard_physical_binding() TO :"runtime_role";
GRANT SELECT ON public.deployment_guard TO :"runtime_role";
-- PostgreSQL requires an updatable column for the Agent's SELECT ... FOR SHARE.
-- Only the timestamp is granted. The group, activation and channel are immutable.
GRANT UPDATE (modified_at) ON public.deployment_guard TO :"runtime_role";
SELECT to_regclass('public.agent_profile') IS NOT NULL AS has_agent \gset
\if :has_agent
GRANT SELECT, INSERT, UPDATE, DELETE ON public.agent_profile, public.agent_memo TO :"runtime_role";
\endif
COMMIT;

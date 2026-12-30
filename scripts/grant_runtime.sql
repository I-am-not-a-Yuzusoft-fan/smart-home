-- For a dedicated database, after migrations. Use psql -v runtime_role=...
-- Require a fresh LOGIN role without ownership, superuser or inherited DDL rights.
\set ON_ERROR_STOP on
BEGIN;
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

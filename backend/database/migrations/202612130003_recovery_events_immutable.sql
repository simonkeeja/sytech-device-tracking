-- Preserve recovery audit history: application events are append-only.
CREATE OR REPLACE FUNCTION public.prevent_recovery_case_event_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'recovery_case_events are append-only; updates and deletes are prohibited';
END;
$$;

DROP TRIGGER IF EXISTS trg_recovery_case_events_immutable ON public.recovery_case_events;
CREATE TRIGGER trg_recovery_case_events_immutable
BEFORE UPDATE OR DELETE ON public.recovery_case_events
FOR EACH ROW EXECUTE FUNCTION public.prevent_recovery_case_event_mutation();

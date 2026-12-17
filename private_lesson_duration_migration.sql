BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.reservations
    ADD COLUMN duration_minutes integer NOT NULL DEFAULT 60
    CHECK (duration_minutes IN (30, 60));

CREATE OR REPLACE FUNCTION public.phase2_sync_private_allocation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
    starts_at timestamptz;
    ends_at timestamptz;
BEGIN
    starts_at := (NEW.booking_date + NEW.booking_time) AT TIME ZONE 'America/Los_Angeles';
    ends_at := starts_at + make_interval(mins => NEW.duration_minutes);
    IF ends_at <= statement_timestamp() THEN
        DELETE FROM public.resource_allocations WHERE reservation_id = NEW.reservation_id;
        RETURN NEW;
    END IF;

    INSERT INTO public.resource_allocations (reservation_id, court_id, coach_id, during)
    VALUES (NEW.reservation_id, NEW.court_id, NEW.coach_id, tstzrange(starts_at, ends_at, '[)'))
    ON CONFLICT (reservation_id) DO UPDATE SET
        court_id = EXCLUDED.court_id, coach_id = EXCLUDED.coach_id, during = EXCLUDED.during;
    RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER phase2_private_allocation
AFTER INSERT OR UPDATE OF booking_date, booking_time, court_id, coach_id, duration_minutes
ON public.reservations
FOR EACH ROW EXECUTE FUNCTION public.phase2_sync_private_allocation();

COMMIT;

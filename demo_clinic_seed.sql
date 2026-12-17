-- Local tennis_academy development data. Run after Phase 2 with ON_ERROR_STOP.
-- Reruns keep existing demo sessions (including cancellations or closed
-- registration) and add missing occurrences with registration open.
-- The window covers the next 28 Pacific calendar days.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL TIME ZONE 'America/Los_Angeles';

DO $$
BEGIN
    IF current_database() <> 'tennis_academy' THEN
        RAISE EXCEPTION 'Connect to tennis_academy before running the clinic demo seed';
    END IF;
END
$$;

SELECT pg_advisory_xact_lock(49121, 1);

INSERT INTO public.clinic_categories (slug, name) VALUES
    ('red-ball-mini', 'Red Ball Mini'),
    ('red-ball', 'Red Ball'),
    ('orange-ball', 'Orange Ball'),
    ('green-ball', 'Green Ball'),
    ('yellow-ball', 'Yellow Ball'),
    ('yellow-ball-intermediate-3', 'Yellow Ball Intermediate 3'),
    ('adult-clinic', 'Adult Clinic')
ON CONFLICT (slug) DO NOTHING;

DO $$
DECLARE
    local_day date := (statement_timestamp() AT TIME ZONE 'America/Los_Angeles')::date;
    item record;
    slot_start timestamptz;
    slot_end timestamptz;
    slot_range tstzrange;
    assigned_coach integer;
    assigned_court integer;
    added integer := 0;
    already_present integer := 0;
    unavailable integer := 0;
BEGIN
    FOR item IN
        WITH plan(slug, iso_day, start_time, end_time) AS (VALUES
            ('red-ball-mini', 1, TIME '15:30', TIME '16:15'),
            ('red-ball', 2, TIME '15:45', TIME '16:45'),
            ('orange-ball', 3, TIME '15:30', TIME '17:15'),
            ('green-ball', 4, TIME '16:00', TIME '17:30'),
            ('yellow-ball', 5, TIME '16:00', TIME '17:30'),
            ('yellow-ball-intermediate-3', 6, TIME '10:00', TIME '11:30'),
            ('adult-clinic', 7, TIME '11:00', TIME '12:30')
        )
        SELECT p.*, c.category_id, c.name, local_day + days.delta AS clinic_date
        FROM plan AS p JOIN public.clinic_categories AS c USING (slug)
        CROSS JOIN generate_series(1, 28) AS days(delta)
        WHERE EXTRACT(ISODOW FROM local_day + days.delta) = p.iso_day
        ORDER BY days.delta
    LOOP
        slot_start := (item.clinic_date + item.start_time) AT TIME ZONE 'America/Los_Angeles';
        slot_end := (item.clinic_date + item.end_time) AT TIME ZONE 'America/Los_Angeles';
        slot_range := tstzrange(slot_start, slot_end, '[)');

        IF EXISTS (
            SELECT 1 FROM public.clinic_sessions AS s
            WHERE s.category_id = item.category_id AND s.starts_at = slot_start
              AND s.title = 'Demo: ' || item.name
        ) THEN
            already_present := already_present + 1;
            CONTINUE;
        END IF;

        SELECT c.coach_id INTO assigned_coach
        FROM public.coaches AS c
        WHERE (
            SELECT range_agg(tsrange(item.clinic_date + h.start_time, item.clinic_date + h.end_time))
            FROM public.coach_teaching_hours AS h
            WHERE h.coach_id = c.coach_id AND h.day_of_week = item.iso_day
        ) @> tsrange(item.clinic_date + item.start_time, item.clinic_date + item.end_time)
          AND NOT EXISTS (
            SELECT 1 FROM public.resource_allocations AS a
            WHERE a.coach_id = c.coach_id AND a.during && slot_range
        )
        ORDER BY (
            SELECT count(*) FROM public.clinic_sessions AS s
            WHERE s.coach_id = c.coach_id AND s.title LIKE 'Demo: %'
        ), c.coach_id
        LIMIT 1;

        SELECT c.court_id INTO assigned_court
        FROM public.courts AS c
        WHERE NOT EXISTS (
            SELECT 1 FROM public.resource_allocations AS a
            WHERE a.court_id = c.court_id AND a.during && slot_range
        )
        ORDER BY (
            SELECT count(*) FROM public.clinic_sessions AS s
            WHERE s.court_id = c.court_id AND s.title LIKE 'Demo: %'
        ), c.court_id
        LIMIT 1;

        IF assigned_coach IS NULL OR assigned_court IS NULL THEN
            unavailable := unavailable + 1;
            RAISE NOTICE 'Skipped % on %: no available coach or court', item.slug, item.clinic_date;
            CONTINUE;
        END IF;

        -- The existing trigger claims both resources. A late conflict rolls
        -- back this seed transaction rather than overwriting an existing booking.
        INSERT INTO public.clinic_sessions
            (category_id, title, starts_at, ends_at, coach_id, court_id, status, enrollment_open)
        VALUES (item.category_id, 'Demo: ' || item.name, slot_start, slot_end,
                assigned_coach, assigned_court, 'scheduled', true);
        added := added + 1;
    END LOOP;

    RAISE NOTICE 'Demo clinics: % added, % already present, % without resources',
        added, already_present, unavailable;
END
$$;

COMMIT;

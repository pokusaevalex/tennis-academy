-- Kim Grant Tennis | Phase 2 schema migration
--
-- Review first. Run the entire file in a fresh pgAdmin Query Tool tab for
-- tennis_academy. The final ROLLBACK makes the first run a rehearsal, including
-- the verification queries. To apply, replace ONLY that final ROLLBACK with
-- COMMIT and run the entire file again during a short booking-write pause.
-- If any statement errors, run ROLLBACK in that tab and resolve the reported
-- issue before retrying. Existing reservations and accounts are never deleted.
--
-- BACKEND CUTOVER
-- The reservation trigger mirrors existing INSERT/UPDATE/DELETE behavior into
-- resource_allocations (DELETE uses FK cascade). Existing IDs, payloads, session
-- auth and legacy constraints remain. Keep staff clinic scheduling disabled
-- until both GET /availability paths and private court selection check the
-- shared range table. Keep existing session-based ownership on every write.
-- Translate PostgreSQL exclusion_violation (SQLSTATE 23P01) to HTTP 409. When
-- only the chosen court conflicts, retry another candidate inside a savepoint
-- or restart the transaction; coach conflicts cannot be solved by changing courts.
-- Pass explicit timestamptz instants for clinic sessions and
-- generate recurring dates in America/Los_Angeles before converting to instants.
-- Write clinic sessions and reservations through their source tables only.
-- Do not expose allocation DML as an API operation. The sync functions run
-- with the caller's permissions. If moving to a least-privilege SQL role,
-- arrange controlled trigger privileges before revoking its allocation DML.
-- Resolve the requester from the existing session. Check staff_accounts for
-- roster and scheduling access; only admins provision staff roles. Application
-- users must not receive direct SQL access to the staff or enrollment tables.
-- Lock the clinic session before allocating the next regular seat (1–7) or
-- drop-in seat (8); report full or duplicate enrollment as HTTP 409. The
-- indexes enforce both limits even if a writer does not use the seat picker.
-- Keep existing reservation cancellation APIs; use separate enrollment APIs.
--
-- ROLLBACK AFTER COMMIT
-- Before anyone creates clinic, family or staff data, stop the app writers,
-- revert any backend cutover, take a backup, then run the separate down script
-- in the commented block at the bottom. Once feature data exists, retain it
-- and use a reviewed forward fix or export/restore plan instead of dropping it.

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL TIME ZONE 'America/Los_Angeles';
SET LOCAL search_path = pg_catalog, public;

DO $$
BEGIN
    IF current_database() <> 'tennis_academy' THEN
        RAISE EXCEPTION 'Open the tennis_academy database before running this migration';
    END IF;
    IF EXISTS (
        SELECT 1
        FROM unnest(ARRAY[
            'account_participants', 'staff_accounts', 'clinic_categories',
            'clinic_series', 'clinic_sessions', 'clinic_enrollments', 'resource_allocations'
        ]) AS expected(table_name)
        WHERE to_regclass('public.' || expected.table_name) IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'A Phase 2 table already exists; inspect the schema before retrying';
    END IF;
    IF NOT EXISTS (SELECT FROM pg_extension WHERE extname = 'btree_gist')
       AND NOT EXISTS (SELECT FROM pg_available_extensions WHERE name = 'btree_gist') THEN
        RAISE EXCEPTION 'btree_gist is unavailable on this PostgreSQL server';
    END IF;
END
$$;

-- Prevent writes between the preflight snapshot, backfill, and trigger install.
LOCK TABLE public.players, public.reservations IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
    bad_id integer;
    conflict_a integer;
    conflict_b integer;
BEGIN
    IF EXISTS (SELECT FROM public.reservations
               WHERE booking_date IS NULL OR NOT isfinite(booking_date) OR booking_time IS NULL) THEN
        RAISE EXCEPTION 'Reservations contain a missing or non-finite date/time; review audit query 5';
    END IF;

    WITH local_starts AS (
        SELECT r.*, r.booking_date + r.booking_time AS local_start
        FROM public.reservations AS r
    ),
    candidates AS (
        SELECT r.*, mapping.valid_instants, mapping.latest_instant
        FROM local_starts AS r
        CROSS JOIN LATERAL (
            SELECT count(DISTINCT candidate.instant) AS valid_instants,
                   max(candidate.instant) AS latest_instant
            FROM (VALUES (INTERVAL '-24 hours'), (INTERVAL '0 hours'),
                         (INTERVAL '24 hours')) AS shifts(delta)
            CROSS JOIN LATERAL (
                SELECT (r.local_start AT TIME ZONE 'UTC') + shifts.delta AS probe
            ) AS sample
            CROSS JOIN LATERAL (
                SELECT (r.local_start AT TIME ZONE 'UTC') -
                       ((sample.probe AT TIME ZONE 'America/Los_Angeles') -
                        (sample.probe AT TIME ZONE 'UTC')) AS instant
            ) AS candidate
            WHERE candidate.instant AT TIME ZONE 'America/Los_Angeles' = r.local_start
        ) AS mapping
    )
    SELECT r.reservation_id INTO bad_id
    FROM candidates AS r
    LEFT JOIN public.players AS p ON p.player_id = r.player_id
    LEFT JOIN public.courts AS c ON c.court_id = r.court_id
    LEFT JOIN public.coaches AS coach ON coach.coach_id = r.coach_id
    WHERE COALESCE(r.latest_instant, r.local_start AT TIME ZONE 'America/Los_Angeles')
            + INTERVAL '60 minutes' > transaction_timestamp()
      AND (r.valid_instants <> 1 OR r.booking_time = TIME '24:00'
           OR p.player_id IS NULL OR c.court_id IS NULL
           OR (r.coach_id IS NOT NULL AND coach.coach_id IS NULL))
    ORDER BY r.reservation_id
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'Unresolved date/time or reference issue on active reservation %; review audit query 5', bad_id;
    END IF;

    WITH starts AS (
        SELECT reservation_id, court_id, coach_id,
               (booking_date + booking_time) AT TIME ZONE 'America/Los_Angeles' AS starts_at
        FROM public.reservations
    ),
    active AS (
        SELECT *, tstzrange(starts_at, starts_at + INTERVAL '60 minutes', '[)') AS during
        FROM starts
        WHERE starts_at + INTERVAL '60 minutes' > transaction_timestamp()
    )
    SELECT a.reservation_id, b.reservation_id INTO conflict_a, conflict_b
    FROM active AS a
    JOIN active AS b ON a.reservation_id < b.reservation_id
                    AND a.during && b.during
                    AND (a.court_id = b.court_id OR a.coach_id = b.coach_id)
    ORDER BY a.reservation_id, b.reservation_id
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'Active reservations % and % overlap; resolve the conflict before retrying',
            conflict_a, conflict_b;
    END IF;
END
$$;

CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public;

CREATE TABLE public.account_participants (
    participant_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_player_id integer NOT NULL REFERENCES public.players (player_id),
    kind text NOT NULL CHECK (kind IN ('self', 'child')),
    display_name text NOT NULL CHECK (btrim(display_name) <> ''),
    archived_at timestamptz,
    UNIQUE (participant_id, owner_player_id),
    CHECK (kind <> 'self' OR archived_at IS NULL)
);
CREATE INDEX account_participants_owner_idx ON public.account_participants (owner_player_id);
CREATE UNIQUE INDEX account_participants_one_self
    ON public.account_participants (owner_player_id) WHERE kind = 'self';

CREATE TABLE public.staff_accounts (
    player_id integer PRIMARY KEY REFERENCES public.players (player_id) ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('admin', 'scheduler', 'roster_viewer')),
    granted_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    CHECK (revoked_at IS NULL OR revoked_at >= granted_at)
);

CREATE TABLE public.clinic_categories (
    category_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    name text NOT NULL CHECK (btrim(name) <> ''),
    description text,
    active boolean NOT NULL DEFAULT true
);

CREATE TABLE public.clinic_series (
    series_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    category_id bigint NOT NULL REFERENCES public.clinic_categories (category_id),
    title text NOT NULL CHECK (btrim(title) <> ''),
    recurrence_rule text NOT NULL CHECK (btrim(recurrence_rule) <> ''),
    local_start_date date NOT NULL CHECK (isfinite(local_start_date)),
    local_start_time time NOT NULL CHECK (local_start_time < TIME '24:00'),
    duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
    timezone text NOT NULL DEFAULT 'America/Los_Angeles' CHECK (timezone = 'America/Los_Angeles'),
    default_coach_id integer NOT NULL REFERENCES public.coaches (coach_id),
    default_court_id integer NOT NULL REFERENCES public.courts (court_id),
    UNIQUE (series_id, category_id)
);
CREATE INDEX clinic_series_category_idx ON public.clinic_series (category_id);
CREATE INDEX clinic_series_coach_idx ON public.clinic_series (default_coach_id);
CREATE INDEX clinic_series_court_idx ON public.clinic_series (default_court_id);

CREATE TABLE public.clinic_sessions (
    session_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    category_id bigint NOT NULL REFERENCES public.clinic_categories (category_id),
    series_id bigint,
    occurrence_key text,
    title text NOT NULL CHECK (btrim(title) <> ''),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz NOT NULL,
    coach_id integer NOT NULL REFERENCES public.coaches (coach_id),
    court_id integer NOT NULL REFERENCES public.courts (court_id),
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'cancelled')),
    enrollment_open boolean NOT NULL DEFAULT false,
    CHECK (isfinite(starts_at) AND isfinite(ends_at) AND ends_at > starts_at),
    CHECK ((series_id IS NULL) = (occurrence_key IS NULL)),
    CHECK (occurrence_key IS NULL OR btrim(occurrence_key) <> ''),
    CHECK (NOT enrollment_open OR status = 'scheduled'),
    FOREIGN KEY (series_id, category_id) REFERENCES public.clinic_series (series_id, category_id),
    UNIQUE (series_id, occurrence_key)
);
CREATE INDEX clinic_sessions_category_start_idx ON public.clinic_sessions (category_id, starts_at);
CREATE INDEX clinic_sessions_coach_idx ON public.clinic_sessions (coach_id);
CREATE INDEX clinic_sessions_court_idx ON public.clinic_sessions (court_id);

CREATE TABLE public.clinic_enrollments (
    enrollment_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    session_id bigint NOT NULL REFERENCES public.clinic_sessions (session_id),
    participant_id bigint NOT NULL,
    owner_player_id integer NOT NULL,
    seat_number smallint NOT NULL CHECK (seat_number BETWEEN 1 AND 8),
    seat_type text GENERATED ALWAYS AS
        (CASE WHEN seat_number = 8 THEN 'drop_in' ELSE 'regular' END) STORED,
    enrolled_at timestamptz NOT NULL DEFAULT now(),
    cancelled_at timestamptz,
    CHECK (cancelled_at IS NULL OR cancelled_at >= enrolled_at),
    FOREIGN KEY (participant_id, owner_player_id)
        REFERENCES public.account_participants (participant_id, owner_player_id)
);
CREATE UNIQUE INDEX clinic_enrollments_active_seat
    ON public.clinic_enrollments (session_id, seat_number) WHERE cancelled_at IS NULL;
CREATE UNIQUE INDEX clinic_enrollments_active_participant
    ON public.clinic_enrollments (session_id, participant_id) WHERE cancelled_at IS NULL;
CREATE INDEX clinic_enrollments_session_idx ON public.clinic_enrollments (session_id);
CREATE INDEX clinic_enrollments_participant_idx ON public.clinic_enrollments (participant_id, owner_player_id);
CREATE INDEX clinic_enrollments_account_idx ON public.clinic_enrollments (owner_player_id, enrolled_at);

CREATE TABLE public.resource_allocations (
    allocation_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    reservation_id integer UNIQUE REFERENCES public.reservations (reservation_id) ON DELETE CASCADE,
    clinic_session_id bigint UNIQUE REFERENCES public.clinic_sessions (session_id) ON DELETE CASCADE,
    court_id integer NOT NULL REFERENCES public.courts (court_id),
    coach_id integer REFERENCES public.coaches (coach_id),
    during tstzrange NOT NULL,
    CHECK (num_nonnulls(reservation_id, clinic_session_id) = 1),
    CHECK (clinic_session_id IS NULL OR coach_id IS NOT NULL),
    CHECK (NOT isempty(during) AND lower_inc(during) AND NOT upper_inc(during)
           AND NOT lower_inf(during) AND NOT upper_inf(during)
           AND isfinite(lower(during)) AND isfinite(upper(during))),
    CONSTRAINT resource_allocations_court_no_overlap
        EXCLUDE USING gist (court_id WITH =, during WITH &&),
    CONSTRAINT resource_allocations_coach_no_overlap
        EXCLUDE USING gist (coach_id WITH =, during WITH &&) WHERE (coach_id IS NOT NULL)
);

-- Legacy private lessons still use separate Pacific date/time fields.
CREATE FUNCTION public.phase2_sync_private_allocation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
    starts_at timestamptz;
BEGIN
    starts_at := (NEW.booking_date + NEW.booking_time) AT TIME ZONE 'America/Los_Angeles';
    IF starts_at + INTERVAL '60 minutes' <= statement_timestamp() THEN
        DELETE FROM public.resource_allocations WHERE reservation_id = NEW.reservation_id;
        RETURN NEW;
    END IF;

    INSERT INTO public.resource_allocations (reservation_id, court_id, coach_id, during)
    VALUES (NEW.reservation_id, NEW.court_id, NEW.coach_id,
            tstzrange(starts_at, starts_at + INTERVAL '60 minutes', '[)'))
    ON CONFLICT (reservation_id) DO UPDATE SET
        court_id = EXCLUDED.court_id, coach_id = EXCLUDED.coach_id, during = EXCLUDED.during;
    RETURN NEW;
END
$$;

CREATE FUNCTION public.phase2_sync_clinic_allocation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    IF NEW.status = 'scheduled' THEN
        INSERT INTO public.resource_allocations (clinic_session_id, court_id, coach_id, during)
        VALUES (NEW.session_id, NEW.court_id, NEW.coach_id, tstzrange(NEW.starts_at, NEW.ends_at, '[)'))
        ON CONFLICT (clinic_session_id) DO UPDATE SET
            court_id = EXCLUDED.court_id, coach_id = EXCLUDED.coach_id, during = EXCLUDED.during;
    ELSE
        DELETE FROM public.resource_allocations WHERE clinic_session_id = NEW.session_id;
    END IF;
    RETURN NEW;
END
$$;

CREATE FUNCTION public.phase2_check_enrollment_open() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
    session_row public.clinic_sessions%ROWTYPE;
BEGIN
    -- Session updates and seat admissions serialize on the same session row.
    SELECT * INTO session_row FROM public.clinic_sessions
    WHERE session_id = NEW.session_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Clinic session % does not exist', NEW.session_id USING ERRCODE = '23503';
    END IF;
    IF NEW.cancelled_at IS NULL THEN
        IF session_row.status <> 'scheduled' OR NOT session_row.enrollment_open
           OR session_row.starts_at <= clock_timestamp() THEN
            RAISE EXCEPTION 'Clinic session % is closed to enrollment', NEW.session_id USING ERRCODE = '23514';
        END IF;
        PERFORM 1 FROM public.account_participants
        WHERE participant_id = NEW.participant_id AND owner_player_id = NEW.owner_player_id
          AND archived_at IS NULL FOR SHARE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Participant is unavailable for this account' USING ERRCODE = '23514';
        END IF;
    END IF;
    RETURN NEW;
END
$$;

INSERT INTO public.account_participants (owner_player_id, kind, display_name)
SELECT player_id, 'self', COALESCE(NULLIF(btrim(name), ''), 'Player ' || player_id)
FROM public.players;

CREATE FUNCTION public.phase2_create_self_participant() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
    INSERT INTO public.account_participants (owner_player_id, kind, display_name)
    VALUES (NEW.player_id, 'self', COALESCE(NULLIF(btrim(NEW.name), ''), 'Player ' || NEW.player_id));
    RETURN NEW;
END
$$;

WITH starts AS (
    SELECT reservation_id, court_id, coach_id,
           (booking_date + booking_time) AT TIME ZONE 'America/Los_Angeles' AS starts_at
    FROM public.reservations
)
INSERT INTO public.resource_allocations (reservation_id, court_id, coach_id, during)
SELECT reservation_id, court_id, coach_id,
       tstzrange(starts_at, starts_at + INTERVAL '60 minutes', '[)')
FROM starts
WHERE starts_at + INTERVAL '60 minutes' > transaction_timestamp();

CREATE TRIGGER phase2_private_allocation
AFTER INSERT OR UPDATE OF booking_date, booking_time, court_id, coach_id ON public.reservations
FOR EACH ROW EXECUTE FUNCTION public.phase2_sync_private_allocation();

CREATE TRIGGER phase2_clinic_allocation
AFTER INSERT OR UPDATE OF status, starts_at, ends_at, court_id, coach_id ON public.clinic_sessions
FOR EACH ROW EXECUTE FUNCTION public.phase2_sync_clinic_allocation();

CREATE TRIGGER phase2_enrollment_open
BEFORE INSERT OR UPDATE OF session_id, participant_id, owner_player_id, seat_number, cancelled_at
ON public.clinic_enrollments
FOR EACH ROW EXECUTE FUNCTION public.phase2_check_enrollment_open();

CREATE TRIGGER phase2_player_self_profile
AFTER INSERT ON public.players
FOR EACH ROW EXECUTE FUNCTION public.phase2_create_self_participant();

-- Verification. The missing counts must both be zero. The legacy count may
-- be positive. Both exclusion constraints and both active unique indexes
-- should appear in the second result set.
SELECT
    (SELECT count(*) FROM public.players) AS player_accounts_preserved,
    (SELECT count(*) FROM public.reservations) AS reservations_preserved,
    (SELECT count(*) FROM public.resource_allocations WHERE reservation_id IS NOT NULL)
        AS active_private_allocations,
    (SELECT count(*) FROM public.resource_allocations WHERE reservation_id IS NOT NULL AND coach_id IS NULL)
        AS active_legacy_court_only_allocations,
    (SELECT count(*) FROM public.players AS p WHERE NOT EXISTS (
        SELECT FROM public.account_participants AS a
        WHERE a.owner_player_id = p.player_id AND a.kind = 'self'
    )) AS missing_self_profiles,
    (SELECT count(*) FROM public.reservations AS r
     WHERE ((r.booking_date + r.booking_time) AT TIME ZONE 'America/Los_Angeles')
               + INTERVAL '60 minutes' > transaction_timestamp()
       AND NOT EXISTS (SELECT FROM public.resource_allocations AS a
                       WHERE a.reservation_id = r.reservation_id)) AS missing_active_allocations;

SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND indexname IN ('resource_allocations_court_no_overlap', 'resource_allocations_coach_no_overlap',
                    'clinic_enrollments_active_seat', 'clinic_enrollments_active_participant')
ORDER BY indexname;

ROLLBACK;

/*
Optional down script, for an already committed migration with NO feature data.
Run separately only after reverting the backend and pausing all writers.
Keep btree_gist installed because it may predate this migration or serve other objects.

BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE public.players, public.reservations IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.account_participants, public.staff_accounts, public.clinic_categories,
           public.clinic_series, public.clinic_sessions, public.clinic_enrollments,
           public.resource_allocations IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT FROM public.clinic_categories)
       OR EXISTS (SELECT FROM public.clinic_series)
       OR EXISTS (SELECT FROM public.clinic_sessions)
       OR EXISTS (SELECT FROM public.clinic_enrollments)
       OR EXISTS (SELECT FROM public.staff_accounts)
       OR EXISTS (SELECT FROM public.account_participants WHERE kind = 'child') THEN
        RAISE EXCEPTION 'Phase 2 feature data exists; use a reviewed recovery plan';
    END IF;
END
$$;
DROP TRIGGER phase2_player_self_profile ON public.players;
DROP TRIGGER phase2_private_allocation ON public.reservations;
DROP TRIGGER phase2_clinic_allocation ON public.clinic_sessions;
DROP TRIGGER phase2_enrollment_open ON public.clinic_enrollments;
DROP FUNCTION public.phase2_create_self_participant();
DROP FUNCTION public.phase2_sync_private_allocation();
DROP FUNCTION public.phase2_sync_clinic_allocation();
DROP FUNCTION public.phase2_check_enrollment_open();
DROP TABLE public.resource_allocations, public.clinic_enrollments, public.clinic_sessions,
           public.clinic_series, public.clinic_categories, public.staff_accounts, public.account_participants;
COMMIT;
*/

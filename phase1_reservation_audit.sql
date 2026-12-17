-- Phase 1 only: read-only checks for the proposed resource_allocations migration.
-- Open this file in pgAdmin's Query Tool for tennis_academy.
-- To see each result separately, execute BEGIN first, then highlight and run each
-- numbered SELECT (including its WITH clause, if any), and finish with ROLLBACK.
-- Use a fresh Query Tool tab so there is no transaction already in progress.
-- No schema objects, rows, or extensions are created or changed by this script.

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- 1. Connection and inventory. Verify the database name and read-only mode.
-- total_reservations includes historical rows and rows with no coach.
SELECT
    current_database() AS database_name,
    current_setting('transaction_read_only') AS read_only,
    current_setting('server_version') AS postgresql_version,
    'America/Los_Angeles' AS lesson_timezone,
    transaction_timestamp() AT TIME ZONE 'America/Los_Angeles' AS audit_time_pacific,
    count(*) AS total_reservations,
    count(*) FILTER (WHERE coach_id IS NULL) AS reservations_without_coach
FROM public.reservations;

-- 2. Reservation inventory. Each row is one existing private lesson.
-- Time values labeled UTC are shown as UTC regardless of pgAdmin's timezone.
-- The end is 60 elapsed minutes after the start. See section 5 for DST issues.
WITH lesson_starts AS (
    SELECT r.*,
           CASE WHEN isfinite(booking_date) THEN
               (booking_date + booking_time) AT TIME ZONE 'America/Los_Angeles'
           END AS starts_at
    FROM public.reservations AS r
)
SELECT reservation_id, player_id, court_id, coach_id, booking_date, booking_time,
       starts_at AT TIME ZONE 'UTC' AS proposed_start_utc,
       (starts_at + INTERVAL '60 minutes') AT TIME ZONE 'UTC' AS proposed_end_utc,
       CASE
           WHEN starts_at IS NULL THEN 'review date'
           WHEN starts_at + INTERVAL '60 minutes' > transaction_timestamp() THEN 'future or in progress'
           ELSE 'historical'
       END AS migration_scope
FROM lesson_starts
ORDER BY booking_date, booking_time, reservation_id;

-- 3. Court and coach overlaps under the proposed [start, end) rule.
-- Each pair appears once per shared resource. Back-to-back lessons do not match.
-- A null coach still participates in court checks. Compare across midnight too.
WITH lesson_ranges AS (
    SELECT r.reservation_id, r.court_id, r.coach_id,
           (r.booking_date + r.booking_time) AT TIME ZONE 'America/Los_Angeles' AS starts_at
    FROM public.reservations AS r
    WHERE isfinite(r.booking_date)
),
ranges AS (
    SELECT *, tstzrange(starts_at, starts_at + INTERVAL '60 minutes', '[)') AS during
    FROM lesson_ranges
)
SELECT resource.kind AS resource_type, resource.id AS resource_id,
       a.reservation_id AS first_reservation_id,
       b.reservation_id AS second_reservation_id,
       a.starts_at AT TIME ZONE 'America/Los_Angeles' AS first_start_pacific,
       b.starts_at AT TIME ZONE 'America/Los_Angeles' AS second_start_pacific,
       CASE WHEN upper(a.during * b.during) > transaction_timestamp()
            THEN 'future or in-progress conflict'
            ELSE 'historical overlap'
       END AS migration_impact
FROM ranges AS a
JOIN ranges AS b
  ON a.reservation_id < b.reservation_id
 AND a.during && b.during
 AND (a.court_id = b.court_id OR a.coach_id = b.coach_id)
CROSS JOIN LATERAL (
    VALUES
        ('court', CASE WHEN a.court_id = b.court_id THEN a.court_id END),
        ('coach', CASE WHEN a.coach_id = b.coach_id THEN a.coach_id END)
) AS resource(kind, id)
WHERE resource.id IS NOT NULL
ORDER BY a.starts_at, b.starts_at, first_reservation_id, second_reservation_id, resource_type;

-- 4. Legacy reservations with no coach. Keep their court allocations.
SELECT reservation_id, court_id, player_id, booking_date, booking_time
FROM public.reservations
WHERE coach_id IS NULL
ORDER BY booking_date, booking_time, reservation_id;

-- 5. Other backfill issues. Zero rows means this check found no such issues.
-- Look for missing foreign-key targets, midnight stored as 24:00, and local
-- starts that can resolve to zero or multiple instants during a DST change.
WITH local_starts AS (
    SELECT r.*,
           CASE WHEN isfinite(r.booking_date) THEN r.booking_date + r.booking_time END AS local_start
    FROM public.reservations AS r
),
resolved AS (
    SELECT r.*, mapping.valid_instants
    FROM local_starts AS r
    CROSS JOIN LATERAL (
        SELECT count(DISTINCT candidate.instant) AS valid_instants
        FROM (VALUES (INTERVAL '-24 hours'), (INTERVAL '0 hours'), (INTERVAL '24 hours')) AS shifts(delta)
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
SELECT r.reservation_id, r.booking_date, r.booking_time, r.court_id, r.coach_id,
       finding.issue
FROM resolved AS r
LEFT JOIN public.players AS p ON p.player_id = r.player_id
LEFT JOIN public.courts AS c ON c.court_id = r.court_id
LEFT JOIN public.coaches AS coach ON coach.coach_id = r.coach_id
CROSS JOIN LATERAL (
    VALUES
        ('Missing or non-finite booking date', r.booking_date IS NULL OR NOT isfinite(r.booking_date)),
        ('Missing booking time', r.booking_time IS NULL),
        ('24:00 normalizes to midnight on the following date', r.booking_time = TIME '24:00'),
        ('Nonexistent Pacific local start', r.local_start IS NOT NULL AND r.valid_instants = 0),
        ('Ambiguous Pacific local start', r.local_start IS NOT NULL AND r.valid_instants > 1),
        ('Missing player reference', p.player_id IS NULL),
        ('Missing court reference', c.court_id IS NULL),
        ('Missing coach reference for a non-null coach ID', r.coach_id IS NOT NULL AND coach.coach_id IS NULL)
) AS finding(issue, flagged)
WHERE finding.flagged
ORDER BY r.reservation_id, finding.issue;

-- 6. Existing constraints and indexes. Check the current PKs, FKs, checks,
-- and uniqueness rules. Indexes are included because a unique index can
-- enforce an invariant even without a separately named table constraint.
SELECT rel.relname AS table_name, 'constraint' AS object_type,
       con.conname AS object_name, pg_get_constraintdef(con.oid) AS definition,
       con.convalidated AS validated_or_valid
FROM pg_constraint AS con
JOIN pg_class AS rel ON rel.oid = con.conrelid
JOIN pg_namespace AS ns ON ns.oid = rel.relnamespace
WHERE ns.nspname = 'public'
  AND rel.relname IN ('reservations', 'players', 'courts', 'coaches', 'coach_teaching_hours', 'resource_allocations')
UNION ALL
SELECT rel.relname, 'index', idx.relname, pg_get_indexdef(i.indexrelid), i.indisvalid
FROM pg_index AS i
JOIN pg_class AS rel ON rel.oid = i.indrelid
JOIN pg_class AS idx ON idx.oid = i.indexrelid
JOIN pg_namespace AS ns ON ns.oid = rel.relnamespace
WHERE ns.nspname = 'public'
  AND rel.relname IN ('reservations', 'players', 'courts', 'coaches', 'coach_teaching_hours', 'resource_allocations')
ORDER BY table_name, object_type, object_name;

-- 7. btree_gist readiness and whether the proposed table already exists.
-- Available means the server offers the extension. Installed is database-specific.
SELECT a.name IS NOT NULL AS btree_gist_available,
       e.oid IS NOT NULL AS btree_gist_installed,
       a.default_version AS available_default_version,
       e.extversion AS installed_version,
       ns.nspname AS installed_schema,
       to_regclass('public.resource_allocations') IS NOT NULL AS resource_allocations_exists
FROM (VALUES ('btree_gist')) AS target(name)
LEFT JOIN pg_available_extensions AS a ON a.name = target.name
LEFT JOIN pg_extension AS e ON e.extname = target.name
LEFT JOIN pg_namespace AS ns ON ns.oid = e.extnamespace;

ROLLBACK;

from datetime import time, timedelta

import psycopg
from psycopg.errors import ExclusionViolation
from psycopg.rows import dict_row


CALENDAR_STARTS = [time(hour, minute) for hour in range(8, 20) for minute in (0, 30)]
LESSON_DURATIONS = (30, 60)

def split_name(display_name):
    parts = display_name.split(maxsplit=1)
    return (parts + ["", ""])[:2]


def profile_record(player_id, changes=None):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row,
    ) as conn:
        query = """
            SELECT name, email, first_name, last_name, phone, street_address,
                   city, state, zip_code, country
            FROM public.players WHERE player_id = %s
        """
        row = conn.execute(query + (" FOR UPDATE" if changes else ""), (player_id,)).fetchone()
        if row is None:
            return None
        if row["first_name"] is None:
            row["first_name"], row["last_name"] = split_name(row["name"])
        if not changes:
            return row

        row.update(changes)
        if "first_name" in changes or "last_name" in changes:
            row["name"] = f"{row['first_name']} {row['last_name']}".strip()
            if not row["first_name"] or len(row["name"]) > 100:
                raise ValueError("Enter a first name and keep the full name within 100 characters.")
            conn.execute("""
                UPDATE public.players SET name = %(name)s, first_name = %(first_name)s,
                    last_name = %(last_name)s WHERE player_id = %(id)s
            """, {**row, "id": player_id})
            conn.execute("""
                UPDATE public.account_participants SET display_name = %(name)s,
                    first_name = %(first_name)s, last_name = %(last_name)s
                WHERE owner_player_id = %(id)s AND kind = 'self'
            """, {**row, "id": player_id})
        conn.execute("""
            UPDATE public.players SET phone = %(phone)s, street_address = %(street_address)s,
                city = %(city)s, state = %(state)s, zip_code = %(zip_code)s, country = %(country)s
            WHERE player_id = %(id)s
        """, {**row, "id": player_id})
        return row


def fetch_family_participants(player_id):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row,
    ) as conn:
        return conn.execute("""
            SELECT participant_id, kind, display_name, first_name, last_name, archived_at
            FROM public.account_participants
            WHERE owner_player_id = %s
            ORDER BY (kind = 'self') DESC, (archived_at IS NOT NULL),
                     lower(display_name), participant_id
        """, (player_id,)).fetchall()


def insert_child_participant(player_id, display_name, first_name, last_name):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row,
    ) as conn:
        return conn.execute("""
            INSERT INTO public.account_participants (owner_player_id, kind, display_name, first_name, last_name)
            VALUES (%s, 'child', %s, %s, %s)
            RETURNING participant_id, kind, display_name, first_name, last_name, archived_at
        """, (player_id, display_name, first_name, last_name)).fetchone()


def update_child_participant(player_id, participant_id, display_name, first_name, last_name, archive):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row,
    ) as conn:
        return conn.execute("""
            UPDATE public.account_participants
            SET display_name = COALESCE(%s, display_name),
                first_name = COALESCE(%s, first_name),
                last_name = COALESCE(%s, last_name),
                archived_at = CASE WHEN %s THEN statement_timestamp() ELSE archived_at END
            WHERE owner_player_id = %s AND participant_id = %s
              AND kind = 'child' AND archived_at IS NULL
            RETURNING participant_id, kind, display_name, first_name, last_name, archived_at
        """, (display_name, first_name, last_name, archive, player_id, participant_id)).fetchone()


# Phase 2 backfilled only active rows. Keep older lessons visible on past dates.
_SCHEDULE = """
    SELECT court_id, coach_id, reservation_id, clinic_session_id, during
    FROM public.resource_allocations
    UNION ALL
    SELECT r.court_id, r.coach_id, r.reservation_id, NULL,
           tstzrange(legacy.starts_at, legacy.starts_at + make_interval(mins => r.duration_minutes), '[)')
    FROM reservations AS r
    CROSS JOIN LATERAL (
        SELECT (r.booking_date + r.booking_time) AT TIME ZONE 'America/Los_Angeles' AS starts_at
    ) AS legacy
    WHERE legacy.starts_at + make_interval(mins => r.duration_minutes) <= statement_timestamp()
      AND NOT EXISTS (
          SELECT 1 FROM public.resource_allocations AS a WHERE a.reservation_id = r.reservation_id
      )
"""

_REQUESTED_SLOT = """
    SELECT tstzrange(starts_at, starts_at + make_interval(mins => %s), '[)') AS during
    FROM (
        SELECT (%s::date + %s::time) AT TIME ZONE 'America/Los_Angeles' AS starts_at
    ) AS start
"""

def fetch_reservations(player_id: int):
    with psycopg.connect(
        host="localhost",
        dbname="tennis_academy",
        user="postgres",
        row_factory=dict_row,
    ) as conn:
        return conn.execute("""
            SELECT r.reservation_id, r.player_id, r.court_id, r.coach_id,
                   c.name AS coach_name, r.booking_date AS date, r.booking_time AS time,
                   r.duration_minutes
            FROM reservations AS r
            LEFT JOIN coaches AS c ON c.coach_id = r.coach_id
            WHERE r.player_id = %s
            ORDER BY r.booking_date, r.booking_time, r.reservation_id
        """, (player_id,)).fetchall()



def _lock_reservation_day(conn, booking_date):
    # Read availability in a new statement after any competing transaction commits.
    conn.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
    conn.execute(
        "SELECT pg_advisory_xact_lock(49120, %s::date - DATE '2000-01-01')",
        (booking_date,),
    )


def insert_reservation(player_id, court_id, booking_date, booking_time, duration_minutes=60):
    with psycopg.connect(
        host="localhost",
        dbname="tennis_academy",
        user="postgres",
        row_factory=dict_row,
    ) as conn:
        _lock_reservation_day(conn, booking_date)
        return conn.execute(f"""
            WITH schedule AS ({_SCHEDULE}), slot AS ({_REQUESTED_SLOT})
            INSERT INTO reservations (player_id, court_id, booking_date, booking_time, duration_minutes)
            SELECT %s, %s, %s, %s, %s
            WHERE NOT EXISTS (
                SELECT 1 FROM schedule CROSS JOIN slot
                WHERE court_id = %s AND schedule.during && slot.during
            )
            RETURNING reservation_id, player_id, court_id,
                      booking_date AS date, booking_time AS time, duration_minutes
        """, (
            duration_minutes, booking_date, booking_time, player_id, court_id, booking_date,
            booking_time, duration_minutes, court_id,
        )).fetchone()

def delete_reservation(reservation_id: int, player_id: int):
    with psycopg.connect(
        host="localhost",
        dbname="tennis_academy",
        user="postgres",
        row_factory=dict_row,
    ) as conn:
        return conn.execute(
            """
            DELETE FROM reservations
            WHERE reservation_id = %s AND player_id = %s
            RETURNING reservation_id
            """,
            (reservation_id, player_id),
        ).fetchone()

def fetch_available_courts(booking_date, booking_time, duration_minutes=60):
    with psycopg.connect(
        host="localhost",
        dbname="tennis_academy",
        user="postgres",
        row_factory=dict_row,
    ) as conn:
        return conn.execute(f"""
            WITH schedule AS ({_SCHEDULE}), slot AS ({_REQUESTED_SLOT})
            SELECT courts.court_id, courts.surface
            FROM courts
            WHERE NOT EXISTS (
                SELECT 1 FROM schedule CROSS JOIN slot
                WHERE schedule.court_id = courts.court_id AND schedule.during && slot.during
            )
            ORDER BY courts.court_id
        """, (duration_minutes, booking_date, booking_time)).fetchall()

def _coach_slots(conn, booking_date, starts, player_id, coach_id=None, durations=LESSON_DURATIONS):
    return conn.execute(f"""
        WITH day AS (SELECT %s::date AS date),
        local_slots AS (
            SELECT start_time, duration_minutes, day.date + start_time AS starts_at,
                   day.date + start_time + make_interval(mins => duration_minutes) AS ends_at
            FROM day CROSS JOIN unnest(%s::time[]) AS times(start_time)
            CROSS JOIN unnest(%s::integer[]) AS lengths(duration_minutes)
        ),
        slots AS (
            SELECT *, tstzrange(instant, instant + make_interval(mins => duration_minutes), '[)') AS during
            FROM local_slots
            CROSS JOIN LATERAL (
                SELECT starts_at AT TIME ZONE 'America/Los_Angeles' AS instant
            ) AS utc_start
        ),
        schedule AS NOT MATERIALIZED ({_SCHEDULE}),
        teaching_hours AS (
            SELECT coach_id, range_agg(tsrange(day.date + start_time, day.date + end_time)) AS coverage
            FROM coach_teaching_hours CROSS JOIN day
            WHERE day_of_week = EXTRACT(ISODOW FROM day.date)
            GROUP BY coach_id
        ),
        slot_courts AS (
            SELECT slots.*, (
                SELECT MIN(court_id) FROM courts AS c
                WHERE NOT EXISTS (
                    SELECT 1 FROM schedule AS r
                    WHERE r.court_id = c.court_id AND r.during && slots.during
                )
            ) AS free_court_id
            FROM slots
        )
        SELECT s.start_time, s.duration_minutes, c.coach_id, c.name AS coach_name, s.free_court_id,
               CASE
                   WHEN lesson.is_own THEN 'yours'
                   WHEN lesson.during IS NOT NULL THEN 'booked'
                   WHEN h.coverage @> tsrange(s.starts_at, s.ends_at)
                        AND s.ends_at <= s.starts_at::date + TIME '20:00'
                        AND s.free_court_id IS NOT NULL THEN 'available'
                   ELSE 'unavailable'
               END AS status,
               CASE WHEN lesson.is_own THEN lesson.reservation_id END AS own_reservation_id,
               CASE WHEN lesson.is_own THEN lesson.court_id END AS own_court_id,
               CASE WHEN lesson.is_own THEN lesson.booking_date END AS own_date,
               CASE WHEN lesson.is_own THEN lesson.booking_time END AS own_time,
               CASE WHEN lesson.is_own THEN lesson.duration_minutes END AS own_duration_minutes
        FROM slot_courts AS s CROSS JOIN coaches AS c
        LEFT JOIN teaching_hours AS h ON h.coach_id = c.coach_id
        LEFT JOIN LATERAL (
            SELECT a.reservation_id, a.court_id, a.during, r.player_id = %s AS is_own,
                   r.booking_date, r.booking_time, r.duration_minutes
            FROM schedule AS a
            LEFT JOIN reservations AS r ON r.reservation_id = a.reservation_id
            WHERE a.coach_id = c.coach_id AND a.during && s.during
            ORDER BY is_own DESC NULLS LAST, lower(a.during), a.reservation_id
            LIMIT 1
        ) AS lesson ON TRUE
        WHERE (%s::int IS NULL OR c.coach_id = %s)
        ORDER BY s.start_time, c.name, c.coach_id, s.duration_minutes
    """, (booking_date, starts, list(durations), player_id, coach_id, coach_id)).fetchall()


def fetch_coach_calendar(booking_date, player_id):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row,
    ) as conn:
        return _coach_slots(conn, booking_date, CALENDAR_STARTS, player_id)


def insert_coach_reservation(player_id, coach_id, booking_date, booking_time, duration_minutes=60):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row,
    ) as conn:
        _lock_reservation_day(conn, booking_date)
        attempted_courts = set()
        while True:
            rows = _coach_slots(conn, booking_date, [booking_time], player_id, coach_id, (duration_minutes,))
            if not rows or rows[0]["status"] != "available":
                return None
            slot = rows[0]
            court_id = slot["free_court_id"]
            if court_id in attempted_courts:
                return None
            attempted_courts.add(court_id)
            try:
                with conn.transaction():
                    reservation = conn.execute("""
                        INSERT INTO reservations (player_id, coach_id, court_id, booking_date, booking_time, duration_minutes)
                        VALUES (%s, %s, %s, %s, %s, %s)
                        RETURNING reservation_id, player_id, coach_id, court_id,
                                  booking_date AS date, booking_time AS time, duration_minutes
                    """, (player_id, coach_id, court_id, booking_date, booking_time, duration_minutes)).fetchone()
            except ExclusionViolation as error:
                if error.diag.constraint_name != "resource_allocations_court_no_overlap":
                    raise
                # A clinic may claim this court after selection. Re-read after the savepoint rollback.
                continue
            return {**reservation, "coach_name": slot["coach_name"]}


def create_player(name, email, password_hash):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres"
    ) as conn:
        row = conn.execute(
            """
            INSERT INTO players (name, email, password_hash)
            VALUES (%s, %s, %s)
            ON CONFLICT (email) DO NOTHING
            RETURNING player_id
            """,
            (name, email, password_hash),
        ).fetchone()

        return row[0] if row else None

def find_player_by_email(email):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres"
    ) as conn:
        return conn.execute(
            """
            SELECT player_id, name, password_hash
            FROM players
            WHERE email = %s
            """,
            (email.lower(),),
        ).fetchone()

#####

def save_player_session(player_id, token_hash, lifetime_seconds):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres"
    ) as conn:
        conn.execute(
            """
            INSERT INTO player_sessions (player_id, token_hash, expires_at)
            VALUES (%s, %s, NOW() + %s * INTERVAL '1 second')
            """,
            (player_id, token_hash, lifetime_seconds),
        )

###

def delete_player_session(token_hash):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres"
    ) as conn:
        conn.execute(
            "DELETE FROM player_sessions WHERE token_hash = %s",
            (token_hash,),
        )


def find_player_by_session(token_hash):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres"
    ) as conn:
        return conn.execute(
            """
            SELECT p.player_id, p.name
            FROM player_sessions AS s
            JOIN players AS p ON p.player_id = s.player_id
            WHERE s.token_hash = %s AND s.expires_at > NOW()
            """,
            (token_hash,),
        ).fetchone()


def _staff_assignment(conn, player_id):
    return conn.execute('''
        SELECT role, coach_id FROM public.staff_accounts
        WHERE player_id = %s AND revoked_at IS NULL AND role IN ('admin', 'scheduler', 'coach')
        FOR SHARE
    ''', (player_id,)).fetchone()


def staff_role(player_id):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row,
    ) as conn:
        staff = _staff_assignment(conn, player_id)
        return staff["role"] if staff else None


def staff_schedule(player_id, day):
    with psycopg.connect(
        host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row,
    ) as conn:
        staff = _staff_assignment(conn, player_id)
        if not staff:
            return None
        weekly = staff["role"] == "coach"
        start = day - timedelta(days=day.weekday()) if weekly else day
        end = start + timedelta(days=7 if weekly else 1)
        coaches = conn.execute('''
            SELECT coach_id, name FROM public.coaches
            WHERE %s::integer IS NULL OR coach_id = %s ORDER BY name, coach_id
        ''', (staff["coach_id"], staff["coach_id"])).fetchall()
        events = conn.execute(f'''
            WITH schedule AS ({_SCHEDULE})
            SELECT s.coach_id, s.court_id, c.title, p.name AS player_name,
                   lower(s.during) AT TIME ZONE 'America/Los_Angeles' AS starts_at,
                   upper(s.during) AT TIME ZONE 'America/Los_Angeles' AS ends_at
            FROM schedule s
            LEFT JOIN public.clinic_sessions c ON c.session_id = s.clinic_session_id
            LEFT JOIN public.reservations r ON r.reservation_id = s.reservation_id
            LEFT JOIN public.players p ON p.player_id = r.player_id
            WHERE s.coach_id = ANY(%s)
              AND s.during && tstzrange(%s::timestamp AT TIME ZONE 'America/Los_Angeles',
                                        %s::timestamp AT TIME ZONE 'America/Los_Angeles', '[)')
            ORDER BY lower(s.during)
        ''', ([coach["coach_id"] for coach in coaches], start, end)).fetchall()
        return {"role": staff["role"], "start": start, "coaches": coaches, "events": events}

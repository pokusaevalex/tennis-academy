from contextlib import contextmanager
from datetime import UTC, date, datetime, time, timedelta
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

import psycopg
from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from psycopg.errors import CheckViolation, ExclusionViolation, ForeignKeyViolation, UniqueViolation
from psycopg.rows import dict_row
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StringConstraints, field_validator


PACIFIC = ZoneInfo("America/Los_Angeles")
WEEKLY = "FREQ=WEEKLY"
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=150,
                                         pattern=r"^[^\p{Cc}]+$")]
BigID = Annotated[int, Field(gt=0, le=2**63 - 1, strict=True)]
ResourceID = Annotated[int, Field(gt=0, le=2**31 - 1, strict=True)]
SessionID = Annotated[int, Path(gt=0, le=2**63 - 1)]
Status = Literal["draft", "scheduled", "cancelled"]


class ClinicInput(BaseModel):
    model_config = ConfigDict(extra="forbid")


class SessionCreate(ClinicInput):
    category_id: BigID
    title: Title
    starts_at: AwareDatetime
    ends_at: AwareDatetime
    coach_id: ResourceID
    court_id: ResourceID
    status: Literal["draft", "scheduled"] = "scheduled"
    enrollment_open: bool = False


class SessionPatch(ClinicInput):
    category_id: BigID | None = None
    title: Title | None = None
    starts_at: AwareDatetime | None = None
    ends_at: AwareDatetime | None = None
    coach_id: ResourceID | None = None
    court_id: ResourceID | None = None
    status: Status | None = None
    enrollment_open: bool | None = None


class SeriesCreate(ClinicInput):
    category_id: BigID
    title: Title
    local_start_date: date
    local_start_time: time
    duration_minutes: Annotated[int, Field(gt=0, le=10080, strict=True)]
    default_coach_id: ResourceID
    default_court_id: ResourceID

    @field_validator("local_start_time")
    @classmethod
    def require_pacific_wall_time(cls, value):
        if value.tzinfo is not None:
            raise ValueError("Weekly start time must be a Pacific wall-clock time without an offset")
        return value


class OccurrencesCreate(ClinicInput):
    from_date: date | None = None
    through_date: date


class EnrollmentCreate(ClinicInput):
    participant_id: BigID
    seat_type: Literal["regular", "drop_in"]


def _connect():
    return psycopg.connect(host="localhost", dbname="tennis_academy", user="postgres", row_factory=dict_row)


@contextmanager
def _staff_write(player_id):
    try:
        with _connect() as conn:
            staff = conn.execute("""
                SELECT player_id FROM public.staff_accounts
                WHERE player_id = %s AND revoked_at IS NULL AND role IN ('admin', 'scheduler')
                FOR SHARE
            """, (player_id,)).fetchone()
            if staff is None:
                raise HTTPException(403, "Scheduling staff access required")
            yield conn
    except ExclusionViolation as error:
        raise HTTPException(409, "The assigned coach or court is already booked for that time") from error
    except ForeignKeyViolation as error:
        raise HTTPException(422, "The selected category, series, coach, or court does not match") from error


_SESSION_LIST = """
    SELECT s.session_id, s.category_id, cat.slug AS category_slug, cat.name AS category_name,
           s.series_id, s.title, s.starts_at, s.ends_at, s.coach_id, c.name AS coach_name,
           s.court_id, s.status, s.enrollment_open,
           7 - capacity.regular_count AS remaining_regular,
           1 - capacity.drop_in_count AS remaining_drop_in
    FROM public.clinic_sessions AS s
    JOIN public.clinic_categories AS cat USING (category_id)
    JOIN public.coaches AS c USING (coach_id)
    CROSS JOIN LATERAL (
        SELECT count(*) FILTER (WHERE seat_type = 'regular') AS regular_count,
               count(*) FILTER (WHERE seat_type = 'drop_in') AS drop_in_count
        FROM public.clinic_enrollments
        WHERE session_id = s.session_id AND cancelled_at IS NULL
    ) AS capacity
"""


def _session_detail(conn, session_id, public_only=False):
    row = conn.execute(_SESSION_LIST + """
        WHERE s.session_id = %s AND (NOT %s OR (s.status = 'scheduled' AND cat.active))
    """, (session_id, public_only)).fetchone()
    if row is None:
        raise HTTPException(404, "Clinic session not found")
    return _pacific_session(row)


def _pacific_session(row):
    return {**row, "starts_at": row["starts_at"].astimezone(PACIFIC),
            "ends_at": row["ends_at"].astimezone(PACIFIC)}


def _validate_session(session):
    if session["ends_at"] <= session["starts_at"]:
        raise HTTPException(422, "Clinic end must be after its start")
    if session["enrollment_open"] and session["status"] != "scheduled":
        raise HTTPException(422, "Only scheduled clinics can open enrollment")


_INSERT_SESSION = """
    INSERT INTO public.clinic_sessions
        (category_id, title, starts_at, ends_at, coach_id, court_id,
         status, enrollment_open, series_id, occurrence_key)
    VALUES (%(category_id)s, %(title)s, %(starts_at)s, %(ends_at)s, %(coach_id)s, %(court_id)s,
            %(status)s, %(enrollment_open)s, %(series_id)s, %(occurrence_key)s)
    ON CONFLICT (series_id, occurrence_key) DO NOTHING
    RETURNING session_id
"""


def _weekly_start(day, local_time):
    local = datetime.combine(day, local_time)
    candidates = {
        local.replace(tzinfo=PACIFIC, fold=fold).astimezone(UTC)
        for fold in (0, 1)
        if local.replace(tzinfo=PACIFIC, fold=fold).astimezone(UTC)
        .astimezone(PACIFIC).replace(tzinfo=None) == local
    }
    if len(candidates) != 1:
        raise HTTPException(422, f"The Pacific start time on {day} is ambiguous or nonexistent")
    return candidates.pop()


_ENROLLMENT_LIST = """
    SELECT e.enrollment_id, e.participant_id, p.display_name AS participant_name,
           e.seat_type, e.enrolled_at, e.cancelled_at, s.session_id, s.title,
           s.starts_at, s.ends_at, s.coach_id, c.name AS coach_name, s.court_id,
           cat.name AS category_name, cat.slug AS category_slug, s.status AS clinic_status,
           CASE WHEN e.cancelled_at IS NOT NULL OR s.status = 'cancelled' THEN 'cancelled'
                WHEN s.starts_at <= statement_timestamp() THEN 'past'
                ELSE 'upcoming'
           END AS status
    FROM public.clinic_enrollments AS e
    JOIN public.account_participants AS p USING (participant_id, owner_player_id)
    JOIN public.clinic_sessions AS s USING (session_id)
    JOIN public.clinic_categories AS cat USING (category_id)
    JOIN public.coaches AS c USING (coach_id)
"""


def _enrollment_result(conn, enrollment_id, player_id, session_id):
    enrollment = conn.execute(_ENROLLMENT_LIST + """
        WHERE e.enrollment_id = %s AND e.owner_player_id = %s
    """, (enrollment_id, player_id)).fetchone()
    return {"enrollment": _pacific_session(enrollment), "clinic": _session_detail(conn, session_id)}


def _lock_participant(conn, participant_id, player_id):
    # Session first, then participant, for both registration and cancellation.
    # The participant lock serializes requests across different clinic sessions.
    return conn.execute("""
        SELECT archived_at FROM public.account_participants
        WHERE participant_id = %s AND owner_player_id = %s
        FOR NO KEY UPDATE
    """, (participant_id, player_id)).fetchone()


def create_clinic_router(current_player):
    router = APIRouter()
    Player = Annotated[dict, Depends(current_player)]

    @router.get("/clinic-categories")
    def clinic_categories(_player: Player):
        with _connect() as conn:
            return conn.execute("""
                SELECT category_id, slug, name, description FROM public.clinic_categories
                WHERE active ORDER BY category_id
            """).fetchall()

    @router.get("/clinic-sessions")
    def clinic_sessions(
        _player: Player, category: Annotated[str | None, Query(max_length=100)] = None,
        category_id: Annotated[int | None, Query(gt=0, le=2**63 - 1)] = None,
        from_date: date | None = None, to_date: date | None = None,
    ):
        if from_date and to_date and from_date > to_date:
            raise HTTPException(422, "from_date must be on or before to_date")
        with _connect() as conn:
            rows = conn.execute(_SESSION_LIST + """
                WHERE s.status = 'scheduled' AND cat.active
                  AND (%(category)s::text IS NULL OR cat.slug = %(category)s)
                  AND (%(category_id)s::bigint IS NULL OR s.category_id = %(category_id)s)
                  AND (%(from_date)s::date IS NULL
                       OR (s.starts_at AT TIME ZONE 'America/Los_Angeles')::date >= %(from_date)s)
                  AND (%(to_date)s::date IS NULL
                       OR (s.starts_at AT TIME ZONE 'America/Los_Angeles')::date <= %(to_date)s)
                ORDER BY s.starts_at, s.session_id
            """, {"category": category, "category_id": category_id,
                  "from_date": from_date, "to_date": to_date}).fetchall()
            return [_pacific_session(row) for row in rows]

    @router.get("/clinic-sessions/{session_id}")
    def clinic_session(session_id: SessionID, _player: Player):
        with _connect() as conn:
            return _session_detail(conn, session_id, public_only=True)

    @router.post("/clinic-sessions/{session_id}/enrollments", status_code=201)
    def enroll_in_clinic(session_id: SessionID, payload: EnrollmentCreate, player: Player):
        player_id = player["player_id"]
        try:
            with _connect() as conn:
                conn.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
                session = conn.execute("""
                    SELECT s.starts_at, s.ends_at, s.status, s.enrollment_open, cat.active
                    FROM public.clinic_sessions AS s JOIN public.clinic_categories AS cat USING (category_id)
                    WHERE s.session_id = %s FOR UPDATE OF s
                """, (session_id,)).fetchone()
                if session is None:
                    raise HTTPException(404, "Clinic session not found")
                participant = _lock_participant(conn, payload.participant_id, player_id)
                if participant is None or participant["archived_at"] is not None:
                    raise HTTPException(404, "Active family profile not found")
                if (session["status"] != "scheduled" or not session["enrollment_open"]
                        or not session["active"] or session["starts_at"] <= datetime.now(UTC)):
                    raise HTTPException(409, "This clinic is closed for registration")

                conflict = conn.execute("""
                    SELECT e.session_id FROM public.clinic_enrollments AS e
                    JOIN public.clinic_sessions AS s USING (session_id)
                    WHERE e.participant_id = %s AND e.cancelled_at IS NULL AND s.status = 'scheduled'
                      AND tstzrange(s.starts_at, s.ends_at, '[)') && tstzrange(%s, %s, '[)')
                    ORDER BY (e.session_id = %s) DESC
                    LIMIT 1
                """, (payload.participant_id, session["starts_at"], session["ends_at"], session_id)).fetchone()
                if conflict:
                    if conflict["session_id"] == session_id:
                        raise HTTPException(409, "This participant is already registered for this clinic")
                    raise HTTPException(409, "This participant has another clinic at that time")

                first, last = (1, 7) if payload.seat_type == "regular" else (8, 8)
                enrolled = conn.execute("""
                    INSERT INTO public.clinic_enrollments
                        (session_id, participant_id, owner_player_id, seat_number)
                    SELECT %s, %s, %s, seats.seat
                    FROM generate_series(%s::integer, %s::integer) AS seats(seat)
                    WHERE NOT EXISTS (
                        SELECT 1 FROM public.clinic_enrollments
                        WHERE session_id = %s AND seat_number = seats.seat AND cancelled_at IS NULL
                    )
                    ORDER BY seats.seat LIMIT 1
                    RETURNING enrollment_id
                """, (session_id, payload.participant_id, player_id, first, last, session_id)).fetchone()
                if enrolled is None:
                    raise HTTPException(409, "No spots of this type remain")
                return _enrollment_result(conn, enrolled["enrollment_id"], player_id, session_id)
        except UniqueViolation as error:
            raise HTTPException(409, "The spot was taken or this participant is already registered") from error
        except CheckViolation as error:
            raise HTTPException(409, "This clinic or family profile is no longer open for registration") from error

    @router.get("/clinic-enrollments")
    def clinic_enrollments(player: Player, response: Response):
        response.headers["Cache-Control"] = "private, no-store"
        with _connect() as conn:
            rows = conn.execute(_ENROLLMENT_LIST + """
                WHERE e.owner_player_id = %s ORDER BY s.starts_at, e.enrollment_id
            """, (player["player_id"],)).fetchall()
            return [_pacific_session(row) for row in rows]

    @router.delete("/clinic-enrollments/{enrollment_id}")
    def cancel_enrollment(enrollment_id: SessionID, player: Player):
        player_id = player["player_id"]
        with _connect() as conn:
            enrollment = conn.execute("""
                SELECT e.session_id, e.participant_id, s.starts_at, s.status
                FROM public.clinic_enrollments AS e
                JOIN public.clinic_sessions AS s USING (session_id)
                WHERE e.enrollment_id = %s AND e.owner_player_id = %s
                FOR UPDATE OF s
            """, (enrollment_id, player_id)).fetchone()
            if enrollment is None:
                raise HTTPException(404, "Clinic registration not found")
            _lock_participant(conn, enrollment["participant_id"], player_id)
            saved = conn.execute("""
                SELECT cancelled_at FROM public.clinic_enrollments
                WHERE enrollment_id = %s AND owner_player_id = %s
            """, (enrollment_id, player_id)).fetchone()
            if saved["cancelled_at"] is None and enrollment["status"] != "cancelled":
                if enrollment["starts_at"] <= datetime.now(UTC):
                    raise HTTPException(409, "Only upcoming registrations can be cancelled")
                conn.execute("""
                    UPDATE public.clinic_enrollments SET cancelled_at = clock_timestamp()
                    WHERE enrollment_id = %s AND owner_player_id = %s
                """, (enrollment_id, player_id))
            return _enrollment_result(conn, enrollment_id, player_id, enrollment["session_id"])

    @router.post("/staff/clinic-sessions", status_code=201)
    def create_session(payload: SessionCreate, player: Player):
        with _staff_write(player["player_id"]) as conn:
            data = payload.model_dump()
            _validate_session(data)
            row = conn.execute(_INSERT_SESSION, {**data, "series_id": None, "occurrence_key": None}).fetchone()
            return _session_detail(conn, row["session_id"])

    @router.patch("/staff/clinic-sessions/{session_id}")
    def change_session(session_id: SessionID, payload: SessionPatch, player: Player):
        with _staff_write(player["player_id"]) as conn:
            changes = payload.model_dump(exclude_unset=True)
            if not changes or any(value is None for value in changes.values()):
                raise HTTPException(422, "Provide at least one non-null field to update")
            row = conn.execute("""
                SELECT * FROM public.clinic_sessions WHERE session_id = %s FOR UPDATE
            """, (session_id,)).fetchone()
            if row is None:
                raise HTTPException(404, "Clinic session not found")
            data = {**row, **changes}
            changes_booking = any(data[field] != row[field] for field in ("starts_at", "ends_at"))
            if (changes_booking or data["status"] == "draft"
                    or (row["status"] == "cancelled" and data["status"] == "scheduled")) and conn.execute("""
                SELECT 1 FROM public.clinic_enrollments WHERE session_id = %s AND cancelled_at IS NULL LIMIT 1
            """, (session_id,)).fetchone():
                raise HTTPException(409, "Cancel the clinic or its active registrations before changing the schedule")
            if data["status"] == "cancelled" and "enrollment_open" not in changes:
                data["enrollment_open"] = False
            _validate_session(data)
            conn.execute("""
                UPDATE public.clinic_sessions
                SET category_id = %(category_id)s, title = %(title)s, starts_at = %(starts_at)s,
                    ends_at = %(ends_at)s, coach_id = %(coach_id)s, court_id = %(court_id)s,
                    status = %(status)s, enrollment_open = %(enrollment_open)s
                WHERE session_id = %(session_id)s
            """, data)
            return _session_detail(conn, session_id)

    @router.post("/staff/clinic-series", status_code=201)
    def create_series(payload: SeriesCreate, player: Player):
        with _staff_write(player["player_id"]) as conn:
            return conn.execute("""
                INSERT INTO public.clinic_series
                    (category_id, title, recurrence_rule, local_start_date, local_start_time,
                     duration_minutes, default_coach_id, default_court_id)
                VALUES (%(category_id)s, %(title)s, %(recurrence_rule)s, %(local_start_date)s,
                        %(local_start_time)s, %(duration_minutes)s, %(default_coach_id)s, %(default_court_id)s)
                RETURNING *
            """, {**payload.model_dump(), "recurrence_rule": WEEKLY}).fetchone()

    @router.post("/staff/clinic-series/{series_id}/occurrences", status_code=201)
    def create_occurrences(series_id: SessionID, payload: OccurrencesCreate, player: Player):
        with _staff_write(player["player_id"]) as conn:
            series = conn.execute("""
                SELECT * FROM public.clinic_series WHERE series_id = %s FOR UPDATE
            """, (series_id,)).fetchone()
            if series is None:
                raise HTTPException(404, "Clinic series not found")
            if series["recurrence_rule"] != WEEKLY:
                raise HTTPException(422, "Only weekly clinic series are supported")
            today = datetime.now(PACIFIC).date()
            first = max(payload.from_date or today, series["local_start_date"], today)
            days = (payload.through_date - first).days
            if not 0 <= days <= 366:
                raise HTTPException(422, "Choose an upcoming generation window of up to 367 days")
            offset = (series["local_start_date"].weekday() - first.weekday()) % 7
            sessions = []
            skipped = 0
            for delta in range(offset, days + 1, 7):
                day = first + timedelta(days=delta)
                starts_at = _weekly_start(day, series["local_start_time"])
                if starts_at <= datetime.now(UTC):
                    continue
                row = conn.execute(_INSERT_SESSION, {
                    "category_id": series["category_id"], "title": series["title"],
                    "starts_at": starts_at, "ends_at": starts_at + timedelta(minutes=series["duration_minutes"]),
                    "coach_id": series["default_coach_id"], "court_id": series["default_court_id"],
                    "status": "scheduled", "enrollment_open": False, "series_id": series_id,
                    "occurrence_key": day.isoformat(),
                }).fetchone()
                if row:
                    sessions.append(_session_detail(conn, row["session_id"]))
                else:
                    skipped += 1
            return {"series_id": series_id, "created": sessions, "already_present": skipped}

    return router

from fastapi import FastAPI, HTTPException
from booking import book_court, cancel_booking
from pydantic import BaseModel
from datetime import datetime, date, time
from zoneinfo import ZoneInfo
from database import fetch_reservations, insert_reservation
from database import staff_role, staff_schedule
from database import profile_record, split_name, fetch_family_participants, insert_child_participant, update_child_participant
from psycopg.errors import ExclusionViolation, ForeignKeyViolation, OperationalError, UniqueViolation
from database import delete_reservation
from pydantic import BaseModel, EmailStr, Field, SecretStr
from pwdlib import PasswordHash
from database import create_player
from database import CALENDAR_STARTS, LESSON_DURATIONS, fetch_available_courts, fetch_coach_calendar, insert_coach_reservation
from database import find_player_by_email
import hashlib
import secrets
from fastapi import Response
from database import save_player_session
from fastapi import Request
from database import find_player_by_session
from database import delete_player_session
from fastapi import Path
from pydantic import ConfigDict, StringConstraints, model_validator
from typing import Annotated, Literal
from clinic_api import create_clinic_router


password_hasher = PasswordHash.recommended()

dummy_hash = password_hasher.hash("placeholder for missing accounts")


app = FastAPI()
WINTER_LODGE_ZONE = ZoneInfo("America/Los_Angeles")

class ReservationRequest(BaseModel):
    court_id: int | None = None
    coach_id: int | None = None
    date: date
    time: time
    duration_minutes: Literal[30, 60] = 60

class SignupRequest(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    email: EmailStr
    password: SecretStr = Field(min_length=8, max_length=128)

class LoginRequest(BaseModel):
    interface: Literal["clubs", "players"] = "players"
    email: EmailStr
    password: SecretStr = Field(max_length=128)


ParticipantName = Annotated[str, StringConstraints(
    strip_whitespace=True, min_length=1, max_length=100, pattern=r"^[^\p{Cc}]+$",
)]


class ChildCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    display_name: ParticipantName | None = None
    first_name: ParticipantName | None = None
    last_name: ParticipantName | None = None

    @model_validator(mode="after")
    def check_names(self):
        if any(getattr(self, key) is None for key in self.model_fields_set):
            raise ValueError("Omit unused fields")
        if self.display_name:
            if self.first_name or self.last_name:
                raise ValueError("Use either display_name or first and last names")
            self.first_name, self.last_name = split_name(self.display_name)
        elif self.first_name and self.last_name:
            self.display_name = f"{self.first_name} {self.last_name}"
            if len(self.display_name) > 100:
                raise ValueError("Full name must be at most 100 characters")
        elif self.model_fields_set != {"archived"}:
            raise ValueError("Provide both names")
        return self


class ChildUpdate(ChildCreate):
    archived: Literal[True] | None = None

    @model_validator(mode="before")
    @classmethod
    def check_archive(cls, data):
        if isinstance(data, dict) and "archived" in data and data["archived"] is not True:
            raise ValueError("Archive actions must set archived to true")
        return data


class ProfileUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    first_name: ParticipantName | None = None
    last_name: ParticipantName | None = None
    phone: str | None = Field(None, max_length=32, pattern=r"^\+?[0-9 ().-]+$")
    street_address: str | None = Field(None, max_length=200, pattern=r"^[^\p{Cc}]+$")
    city: ParticipantName | None = None
    state: ParticipantName | None = None
    zip_code: str | None = Field(None, pattern=r"^[A-Za-z0-9][A-Za-z0-9 -]{1,14}$")
    country: ParticipantName | None = None

    @model_validator(mode="after")
    def validate_changes(self):
        if not self.model_fields_set:
            raise ValueError("Provide a profile change")
        for key in self.model_fields_set & {"first_name", "last_name"}:
            if not getattr(self, key):
                raise ValueError("Names cannot be empty")
        if self.phone and not 7 <= sum(c.isdigit() for c in self.phone) <= 15:
            raise ValueError("Phone must contain 7 to 15 digits")
        return self


@app.get("/profile")
def get_profile(request: Request, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    return profile_record(get_current_player(request)["player_id"])


@app.patch("/profile")
def update_profile(payload: ProfileUpdate, request: Request, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    player = get_current_player(request)
    try:
        return profile_record(player["player_id"], payload.model_dump(exclude_unset=True))
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


@app.get("/family/participants")
def get_family_participants(request: Request, response: Response):
    player = get_current_player(request)
    response.headers["Cache-Control"] = "private, no-store"
    rows = fetch_family_participants(player["player_id"])
    for row in rows:
        if row["first_name"] is None:
            row["first_name"], row["last_name"] = split_name(row["display_name"])
    return rows


@app.post("/family/participants", status_code=201)
def create_child_participant(child: ChildCreate, request: Request):
    player = get_current_player(request)
    return insert_child_participant(player["player_id"], child.display_name, child.first_name, child.last_name)


@app.patch("/family/participants/{participant_id}")
def edit_child_participant(
    participant_id: Annotated[int, Path(gt=0, le=2**63 - 1)],
    child: ChildUpdate,
    request: Request,
):
    player = get_current_player(request)
    participant = update_child_participant(
        player["player_id"], participant_id, child.display_name, child.first_name, child.last_name, child.archived is True,
    )
    if participant is None:
        raise HTTPException(404, "Active child profile not found")
    return participant


@app.get("/")
def home():
    return {"message": "Welcome to CourtSide Academy"}
##
courts = {
    1: "available",
    2: "booked",
    3: "available",
    4: "available"
}


##


reservations = []
###
@app.get("/courts")
def get_courts():

    return courts


##


@app.get("/courts/{court_id}")
def get_court(court_id: int):
     if court_id not in courts:
       raise HTTPException(status_code=404, detail="Court not found")

     return {
        "court_id": court_id,
        "status": courts[court_id]
    }


##


@app.post("/courts/{court_id}/book")
def reserve_court(court_id: int):
    if court_id not in courts:
        raise HTTPException(status_code=404, detail="Court not found")

    try:
        book_court(courts, court_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error))

    return {"court_id": court_id, "status": "booked"}
###
@app.delete("/courts/{court_id}/booking")
def cancel_reservation(court_id: int):
    if court_id not in courts:
        raise HTTPException(status_code=404, detail="Court not found")

    try:
        cancel_booking(courts, court_id)
    except ValueError as error:
        raise HTTPException(status_code=409, detail=str(error))

    return {"court_id": court_id, "status": "available"}

##

@app.post("/reservations", status_code=201)
def create_reservation(reservation: ReservationRequest, request: Request):
    player = get_current_player(request)
    if (reservation.court_id is None) == (reservation.coach_id is None):
        raise HTTPException(422, "Choose either a coach or a court")

    try:
        if reservation.coach_id is not None:
            if reservation.time not in CALENDAR_STARTS or reservation.time.tzinfo is not None:
                raise HTTPException(422, "Choose a Winter Lodge calendar start time")
            if datetime.combine(reservation.date, reservation.time, WINTER_LODGE_ZONE) <= datetime.now(WINTER_LODGE_ZONE):
                raise HTTPException(422, "Choose a future lesson")
            booked = insert_coach_reservation(
                player["player_id"], reservation.coach_id, reservation.date, reservation.time,
                reservation.duration_minutes,
            )
        else:
            booked = insert_reservation(
                player["player_id"], reservation.court_id, reservation.date, reservation.time,
                reservation.duration_minutes,
            )
    except (ExclusionViolation, UniqueViolation) as error:
        raise HTTPException(409, "Time slot already booked") from error
    except ForeignKeyViolation as error:
        raise HTTPException(404, "Player, coach, or court not found") from error

    if booked is None:
        raise HTTPException(409, "This slot is no longer available")
    return booked


####


@app.get("/reservations")
def get_reservations(request: Request):
    player = get_current_player(request)
    return fetch_reservations(player["player_id"])

####

@app.delete("/reservations/{reservation_id}")
def cancel_reservation_by_id(reservation_id: int, request: Request):
    player = get_current_player(request)
    deleted = delete_reservation(reservation_id, player["player_id"])
    if deleted is None:
        raise HTTPException(status_code=404, detail="Reservation not found")

    return {"reservation_id": deleted["reservation_id"], "status": "cancelled"}

#####



@app.get("/availability")
def get_availability(
    request: Request, response: Response, booking_date: date, booking_time: time | None = None,
    duration_minutes: int = 60,
):
    if duration_minutes not in LESSON_DURATIONS:
        raise HTTPException(422, "Lesson duration must be 30 or 60 minutes")
    if booking_time is not None:
        return fetch_available_courts(booking_date, booking_time, duration_minutes)

    player = get_current_player(request)
    response.headers["Cache-Control"] = "private, no-store"
    coaches = {}
    slots = {start: [] for start in CALENDAR_STARTS}
    available = {}
    for row in fetch_coach_calendar(booking_date, player["player_id"]):
        coach_id = row["coach_id"]
        start = row["start_time"]
        duration = row["duration_minutes"]
        options = available.setdefault((start, coach_id), [])
        if row["status"] == "available":
            options.append(duration)
        if duration != duration_minutes:
            continue
        coaches[coach_id] = {"coach_id": coach_id, "name": row["coach_name"]}
        cell = {"coach_id": coach_id, "status": row["status"], "available_durations": options}
        if row["status"] == "yours":
            cell.update(
                reservation_id=row["own_reservation_id"], court_id=row["own_court_id"],
                reservation_date=row["own_date"], reservation_time=row["own_time"],
                duration_minutes=row["own_duration_minutes"],
            )
        slots[start].append(cell)
    return {
        "date": booking_date,
        "coaches": list(coaches.values()),
        "slots": [{"time": start, "coaches": cells} for start, cells in slots.items()],
    }

###

@app.post("/signup", status_code=201)
def signup(player: SignupRequest):
    name = player.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Enter your name")

    email = player.email.lower()
    hashed_password = password_hasher.hash(player.password.get_secret_value())
    player_id = create_player(name, email, hashed_password)

    if player_id is None:
        raise HTTPException(status_code=409, detail="Email already registered")

    return {"player_id": player_id, "name": name, "email": email}

###

@app.post("/login")
def login(credentials: LoginRequest, response: Response):
    try:
        player = find_player_by_email(credentials.email)
    except OperationalError as error:
        raise HTTPException(
            503, "Sign-in is unavailable because the server could not connect to the database."
        ) from error
    saved_hash = player[2] if player else None

    password_matches = password_hasher.verify(
        credentials.password.get_secret_value(),
        saved_hash or dummy_hash,
    )

    if not saved_hash or not password_matches:
        raise HTTPException(status_code=401, detail="Invalid email or password")

    lifetime_seconds = 8 * 60 * 60
    token = secrets.token_urlsafe(32)
    token_hash = hashlib.sha256(token.encode()).hexdigest()

    try:
        role = staff_role(player[0])
        if credentials.interface == "clubs" and not role:
            raise HTTPException(403, "This account does not have staff scheduling access.")
        save_player_session(player[0], token_hash, lifetime_seconds)
    except OperationalError as error:
        raise HTTPException(
            503, "Sign-in is unavailable because the server could not save your session."
        ) from error

    response.set_cookie(
        key="player_session",
        value=token,
        max_age=lifetime_seconds,
        httponly=True,
        samesite="lax",
        secure=False,  # Local HTTP only. Use True when deployed over HTTPS.
    )

    return {"player_id": player[0], "name": player[1], "staff_role": role}


###

@app.post("/logout", status_code=204)
def logout(request: Request, response: Response):
    token = request.cookies.get("player_session")
    if token:
        token_hash = hashlib.sha256(token.encode()).hexdigest()
        delete_player_session(token_hash)

    response.delete_cookie("player_session", httponly=True, samesite="lax")


@app.get("/me")
def get_current_player(request: Request):
    token = request.cookies.get("player_session")
    if not token:
        raise HTTPException(status_code=401, detail="Please sign in")

    token_hash = hashlib.sha256(token.encode()).hexdigest()
    player = find_player_by_session(token_hash)

    if player is None:
        raise HTTPException(status_code=401, detail="Please sign in")

    return {"player_id": player[0], "name": player[1]}


app.include_router(create_clinic_router(get_current_player))


@app.get("/staff/schedule")
def get_staff_schedule(day: date, request: Request, response: Response):

    player = get_current_player(request)

    if not 1900 <= day.year <= 9998:
        raise HTTPException(422, "Choose a valid schedule date")

    schedule = staff_schedule(player["player_id"], day)

    if schedule is None:
        raise HTTPException(403, "This account does not have staff scheduling access.")
    response.headers["Cache-Control"] = "private, no-store"
    return schedule

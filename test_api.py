import hashlib
import unittest
from datetime import date, time, timedelta
from datetime import datetime
from unittest.mock import patch
from fastapi.testclient import TestClient
from api import app, WINTER_LODGE_ZONE

client = TestClient(app)


class TestAPI(unittest.TestCase):

    @patch("api.fetch_available_courts", return_value=[{"court_id": 3, "surface": "Hard"}])
    def test_availability_with_time_retains_existing_response(self, fetch):
        response = client.get("/availability?booking_date=2026-12-11&booking_time=10:00")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), [{"court_id": 3, "surface": "Hard"}])
        fetch.assert_called_once_with(date(2026, 12, 11), time(10), 60)

    def test_daily_availability_requires_session(self):
        response = client.get("/availability?booking_date=2026-12-11")

        self.assertEqual(response.status_code, 401)

    @patch("api.find_player_by_session", return_value=(5, "Player"))
    @patch("database.psycopg.connect")
    def test_daily_availability_returns_slots_and_masks_other_bookings(self, connect, _session):
        execute = connect.return_value.__enter__.return_value.execute
        execute.return_value.fetchall.return_value = [
            {"coach_id": 1, "coach_name": "Avery", "start_time": time(8), "status": "available",
             "duration_minutes": 30},
            {"coach_id": 1, "coach_name": "Avery", "start_time": time(8), "status": "booked",
             "duration_minutes": 60},
            {"coach_id": 2, "coach_name": "Jordan", "start_time": time(8), "status": "yours",
             "duration_minutes": 60, "own_reservation_id": 42, "own_court_id": 3,
             "own_date": date(2026, 12, 11), "own_time": time(8), "own_duration_minutes": 60},
        ]
        response = client.get(
            "/availability?booking_date=2026-12-11",
            headers={"Cookie": "player_session=test-token"},
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "private, no-store")
        payload = response.json()
        self.assertEqual(payload["date"], "2026-12-11")
        self.assertEqual(payload["coaches"], [
            {"coach_id": 1, "name": "Avery"}, {"coach_id": 2, "name": "Jordan"},
        ])
        self.assertEqual([slot["time"] for slot in payload["slots"]], [
            f"{hour:02}:{minute:02}:00" for hour in range(8, 20) for minute in (0, 30)
        ])
        self.assertEqual(payload["slots"][0]["coaches"], [
            {"coach_id": 1, "status": "booked", "available_durations": [30]},
            {"coach_id": 2, "status": "yours", "available_durations": [], "reservation_id": 42,
             "court_id": 3, "reservation_date": "2026-12-11", "reservation_time": "08:00:00",
             "duration_minutes": 60},
        ])
        execute.assert_called_once()
        sql, params = execute.call_args.args
        self.assertIn("CASE WHEN lesson.is_own THEN lesson.reservation_id END", sql)
        self.assertIn("EXTRACT(ISODOW FROM day.date)", sql)
        self.assertEqual(params[0], date(2026, 12, 11))
        self.assertEqual(params[3], 5)

    @patch("api.find_player_by_session", return_value=(5, "Player"))
    @patch("database.psycopg.connect")
    def test_coach_booking_locks_day_before_choosing_and_inserting_court(self, connect, _session):
        day = datetime.now(WINTER_LODGE_ZONE).date() + timedelta(days=1)
        execute = connect.return_value.__enter__.return_value.execute
        execute.return_value.fetchall.return_value = [
            {"status": "available", "free_court_id": 4, "coach_name": "Avery"},
        ]
        execute.return_value.fetchone.return_value = {"court_id": 4, "coach_id": 7}
        response = client.post("/reservations", headers={"Cookie": "player_session=test-token"},
                               json={"coach_id": 7, "date": day.isoformat(), "time": "10:00"})

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json(), {"court_id": 4, "coach_id": 7, "coach_name": "Avery"})
        configure, lock, choose, insert = [call.args for call in execute.call_args_list]
        self.assertIn("READ COMMITTED", configure[0])
        self.assertIn("pg_advisory_xact_lock", lock[0])
        self.assertEqual(lock[1], (day,))
        self.assertIn("free_court_id", choose[0])
        self.assertIn("INSERT INTO reservations", insert[0])
        self.assertEqual(insert[1], (5, 7, 4, day, time(10), 60))

    @patch("api.find_player_by_session", return_value=(5, "Player"))
    @patch("database.psycopg.connect")
    def test_unavailable_coach_slot_returns_conflict_without_insert(self, connect, _session):
        day = datetime.now(WINTER_LODGE_ZONE).date() + timedelta(days=1)
        execute = connect.return_value.__enter__.return_value.execute
        execute.return_value.fetchall.return_value = [{"status": "unavailable"}]
        response = client.post("/reservations", headers={"Cookie": "player_session=test-token"},
                               json={"coach_id": 7, "date": day.isoformat(), "time": "10:00"})

        self.assertEqual(response.status_code, 409)
        self.assertEqual(execute.call_count, 3)

    def test_get_courts(self):
        response = client.get("/courts")
        self.assertEqual(response.status_code, 200)

    def test_get_single_court(self):
        response = client.get("/courts/1")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["court_id"], 1)

    def test_nonexistent_court(self):
        response = client.get("/courts/99")
        self.assertEqual(response.status_code, 404)

    @patch("database.psycopg.connect")
    def test_logout_deletes_matching_session_and_clears_cookie(self, connect):
        with TestClient(app) as signed_in_client:
            token = "test-session-token"
            signed_in_client.cookies.set("player_session", token, domain="testserver.local", path="/")
            response = signed_in_client.post("/logout")

            self.assertEqual(response.status_code, 204)
            self.assertEqual(response.content, b"")
            self.assertIn("Max-Age=0", response.headers["set-cookie"])
            self.assertNotIn("player_session", signed_in_client.cookies)
            self.assertEqual(signed_in_client.get("/me").status_code, 401)
            connect.return_value.__enter__.return_value.execute.assert_called_once_with(
                "DELETE FROM player_sessions WHERE token_hash = %s",
                (hashlib.sha256(token.encode()).hexdigest(),),
            )

    @patch("api.delete_player_session")
    def test_logout_without_cookie_succeeds(self, delete_session):
        response = client.post("/logout")

        self.assertEqual(response.status_code, 204)
        self.assertIn("Max-Age=0", response.headers["set-cookie"])
        delete_session.assert_not_called()

    def test_reservation_list_and_cancel_require_session(self):
        self.assertEqual(client.get("/reservations").status_code, 401)
        self.assertEqual(client.delete("/reservations/10").status_code, 401)

    @patch("api.find_player_by_session", return_value=(5, "Player"))
    @patch("database.psycopg.connect")
    def test_list_reservations_filters_and_orders_by_slot(self, connect, find_player):
        execute = connect.return_value.__enter__.return_value.execute
        execute.return_value.fetchall.return_value = []
        response = client.get("/reservations", headers={"Cookie": "player_session=test-token"})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), [])
        find_player.assert_called_once_with(hashlib.sha256(b"test-token").hexdigest())
        sql, params = execute.call_args.args
        self.assertIn("WHERE r.player_id = %s", sql)
        self.assertIn("ORDER BY r.booking_date, r.booking_time, r.reservation_id", sql)
        self.assertIn("LEFT JOIN coaches", sql)
        self.assertEqual(params, (5,))

    @patch("api.find_player_by_session", side_effect=[(5, "Other player"), (2, "Owner")])
    @patch("database.psycopg.connect")
    def test_only_reservation_owner_can_cancel(self, connect, find_player):
        execute = connect.return_value.__enter__.return_value.execute
        execute.return_value.fetchone.side_effect = [None, {"reservation_id": 10}]

        denied = client.delete("/reservations/10", headers={"Cookie": "player_session=other-token"})
        allowed = client.delete("/reservations/10", headers={"Cookie": "player_session=owner-token"})

        self.assertEqual(denied.status_code, 404)
        self.assertEqual(allowed.status_code, 200)
        self.assertEqual(allowed.json(), {"reservation_id": 10, "status": "cancelled"})
        self.assertEqual(
            [call.args[0] for call in find_player.call_args_list],
            [hashlib.sha256(token).hexdigest() for token in (b"other-token", b"owner-token")],
        )
        self.assertEqual(execute.call_count, 2)
        for call, player_id in zip(execute.call_args_list, (5, 2)):
            sql, params = call.args
            self.assertIn("WHERE reservation_id = %s AND player_id = %s", sql)
            self.assertEqual(params, (10, player_id))

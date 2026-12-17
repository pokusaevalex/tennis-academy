-- Optional Winter Lodge demo data. Apply after the existing coach migration.
BEGIN;

SELECT pg_advisory_xact_lock(49121, 0);

WITH demo(name) AS (
    VALUES ('Demo Coach Avery'), ('Demo Coach Jordan')
)
INSERT INTO coaches (name)
SELECT demo.name
FROM demo
WHERE NOT EXISTS (SELECT 1 FROM coaches WHERE coaches.name = demo.name);

INSERT INTO coach_teaching_hours (coach_id, day_of_week, start_time, end_time)
SELECT c.coach_id, days.day, TIME '08:00', TIME '20:00'
FROM coaches AS c
CROSS JOIN generate_series(1, 7) AS days(day)
WHERE c.name IN ('Demo Coach Avery', 'Demo Coach Jordan')
  AND NOT EXISTS (
      SELECT 1
      FROM coach_teaching_hours AS h
      WHERE h.coach_id = c.coach_id AND h.day_of_week = days.day
        AND h.start_time = TIME '08:00' AND h.end_time = TIME '20:00'
  );

COMMIT;

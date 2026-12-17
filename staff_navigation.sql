BEGIN;
ALTER TABLE public.staff_accounts
    ADD COLUMN coach_id integer REFERENCES public.coaches(coach_id),
    DROP CONSTRAINT staff_accounts_role_check,
    ADD CONSTRAINT staff_accounts_role_check
        CHECK (role IN ('admin', 'scheduler', 'roster_viewer', 'coach')),
    ADD CONSTRAINT staff_coach_link CHECK ((role = 'coach') = (coach_id IS NOT NULL));
COMMIT;

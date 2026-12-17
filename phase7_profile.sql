BEGIN;
ALTER TABLE public.players
    ADD COLUMN first_name text,
    ADD COLUMN last_name text,
    ADD COLUMN phone text,
    ADD COLUMN street_address text,
    ADD COLUMN city text,
    ADD COLUMN state text,
    ADD COLUMN zip_code text,
    ADD COLUMN country text;

ALTER TABLE public.account_participants
    ADD COLUMN first_name text,
    ADD COLUMN last_name text;
COMMIT;

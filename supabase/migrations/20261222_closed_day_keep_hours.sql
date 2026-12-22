-- ═════════════════════════════════════════════════════════════════════════════
-- 20261222_closed_day_keep_hours.sql
--
-- Lets a Closed lab day leave the week's required hours alone (e.g. the class
-- is working at a robotics tournament that day).
--
--   lab_calendar.keep_required_hours
--     false (default) — a Closed day reduces the week, exactly as before
--     true            — the lab is closed but full weekly hours are still owed
--   lab_calendar.signup_hours_per_class   (only used with the setting above)
--     blank (default) — hours to book come from the lab days still open
--     a number        — hours each class must book in Lab Sign Up that week,
--                       e.g. 2 for a final exam; the rest is done at the event
--
-- Every existing row gets false / blank, so no past or future week changes.
-- No policy or permission changes. Safe to run more than once.
--
-- HOW TO RUN: as written this ends in ROLLBACK (dry run, nothing is saved).
-- Check that every "ok" is true, then change the last line to COMMIT; and run.
-- ═════════════════════════════════════════════════════════════════════════════

BEGIN;

ALTER TABLE public.lab_calendar
  ADD COLUMN IF NOT EXISTS keep_required_hours boolean NOT NULL DEFAULT false;

ALTER TABLE public.lab_calendar
  ADD COLUMN IF NOT EXISTS signup_hours_per_class smallint
  CONSTRAINT lab_calendar_signup_hours_range CHECK (signup_hours_per_class BETWEEN 0 AND 40);

COMMENT ON COLUMN public.lab_calendar.keep_required_hours IS
  'Closed days only: true = the closure does not reduce the week''s required lab hours.';
COMMENT ON COLUMN public.lab_calendar.signup_hours_per_class IS
  'With keep_required_hours: hours each class must book in Lab Sign Up that week. NULL = work it out from the open lab days.';

-- Have the API pick up the new column right away
NOTIFY pgrst, 'reload schema';

SELECT n, check_name, ok, detail FROM (
  SELECT 1 AS n, 'column added, required, defaults to false' AS check_name,
         EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'lab_calendar'
                    AND column_name = 'keep_required_hours' AND data_type = 'boolean'
                    AND is_nullable = 'NO' AND column_default = 'false') AS ok,
         NULL::text AS detail
  UNION ALL
  SELECT 2, 'hours-to-book column added, may be blank, 0 to 40',
         EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'lab_calendar'
                    AND column_name = 'signup_hours_per_class' AND data_type = 'smallint' AND is_nullable = 'YES')
         AND EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conrelid = 'public.lab_calendar'::regclass AND conname = 'lab_calendar_signup_hours_range'), NULL
  UNION ALL
  SELECT 3, 'signed-in users can read and save both',
         has_column_privilege('authenticated', 'public.lab_calendar', 'keep_required_hours', 'SELECT')
         AND has_column_privilege('authenticated', 'public.lab_calendar', 'keep_required_hours', 'INSERT')
         AND has_column_privilege('authenticated', 'public.lab_calendar', 'keep_required_hours', 'UPDATE')
         AND has_column_privilege('authenticated', 'public.lab_calendar', 'signup_hours_per_class', 'SELECT')
         AND has_column_privilege('authenticated', 'public.lab_calendar', 'signup_hours_per_class', 'INSERT')
         AND has_column_privilege('authenticated', 'public.lab_calendar', 'signup_hours_per_class', 'UPDATE'), NULL
  UNION ALL
  SELECT 4, 'INFO: closed days that keep full hours (0 on first run)', NULL,
         (SELECT count(*) FILTER (WHERE keep_required_hours) || ' of ' || count(*) || ' closed days'
            FROM public.lab_calendar WHERE status = 'Closed')
) v ORDER BY n;

ROLLBACK;

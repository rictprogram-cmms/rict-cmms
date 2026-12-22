-- ═════════════════════════════════════════════════════════════════════════════
-- 20261222b_lab_signup_lead_days.sql
--
-- Adds the "Lab Signup — Days Before Class Starts" option to Settings →
-- General → Lab Signup. Starts at 14, the number that was fixed in the code,
-- so nothing changes until someone edits it. Safe to run more than once: an
-- existing value is never overwritten. No policy or permission changes.
--
-- HOW TO RUN: as written this ends in ROLLBACK (dry run, nothing is saved).
-- Check that both rows show ok = true, then change the last line to COMMIT;
-- and run it again.
-- ═════════════════════════════════════════════════════════════════════════════

BEGIN;

INSERT INTO public.settings (setting_key, setting_value, description, category, updated_at, updated_by)
SELECT 'lab_signup_lead_days', '14',
       'How many days before a class starts students can begin signing up for its lab hours',
       -- same group on the Settings page as "Weeks to Show"
       coalesce((SELECT category FROM public.settings WHERE setting_key = 'lab_weeks_to_display' LIMIT 1), 'Lab Signup'),
       now(), 'migration'
WHERE NOT EXISTS (SELECT 1 FROM public.settings WHERE setting_key = 'lab_signup_lead_days');

SELECT 1 AS n, 'setting exists exactly once' AS check_name,
       count(*) = 1 AS ok, 'value: ' || string_agg(setting_value, ', ') AS detail
  FROM public.settings WHERE setting_key = 'lab_signup_lead_days'
UNION ALL
SELECT 2, 'value is a whole number from 0 to 120',
       coalesce(bool_and(CASE WHEN setting_value ~ '^\d{1,3}$' THEN setting_value::int <= 120 ELSE false END), false), NULL
  FROM public.settings WHERE setting_key = 'lab_signup_lead_days'
ORDER BY n;

ROLLBACK;

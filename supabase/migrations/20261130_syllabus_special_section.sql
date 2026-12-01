-- ═══════════════════════════════════════════════════════════════════════════
-- RICT CMMS — Syllabus: optional "Special Notes for This Course" section
-- File: supabase/migrations/20261130_syllabus_special_section.sql
--
-- Purpose
--   Some semesters a course has a one-off the students need to know about —
--   a tour they must be on campus for, a guest speaker, a required event.
--   Until now there was nowhere on the syllabus to put it. This adds an
--   OPTIONAL section, entered on the wizard's Dates step, that prints as its
--   own heading right after Course Information.
--
--   The body is formatted text (bold, italic, underline, larger text,
--   headings, blank lines, bulleted / numbered lists, links). It is stored as
--   a small, cleaned subset of HTML — src/lib/richText.js is the only thing
--   that writes it, and it re-cleans the value again every time it is printed
--   or exported, so nothing in this column is ever trusted as-is.
--
-- Contents
--   1. syllabus_templates.special_section_title         heading for the section
--   2. syllabus_templates.special_section_html          the formatted body
--   3. syllabus_templates.special_section_carried_from  review flag (see below)
--   4. Consolidated verification SELECT (last statement before ROLLBACK)
--
--   special_section_carried_from
--     Set to the SOURCE semester (e.g. 'Fall 2026') when a syllabus is copied
--     to another semester (Duplicate, or Roll forward in the Syllabus Library)
--     and the source had a special section. The section is carried over, but a
--     tour date from last year is almost certainly wrong — so the wizard shows
--     "carried over from Fall 2026, review it" and the Preview step lists it
--     as something to fix until the instructor confirms or removes it.
--     NULL = nothing to review.
--
-- DRY RUN: ends with ROLLBACK. Review the verification output, then swap the
-- final ROLLBACK to COMMIT and re-run.
--
-- ORDER MATTERS: COMMIT this BEFORE pushing the matching code. The wizard
-- saves the whole syllabus row, so a save from the new code against a
-- database without these columns fails ("column ... does not exist").
--
-- Safety
--   • Additive only — three nullable columns, no defaults, no backfill.
--     Every existing syllabus keeps all three NULL and prints exactly as
--     it does today.
--   • Re-runnable: ADD COLUMN IF NOT EXISTS.
--   • RLS: new columns inherit the table's existing policies and grants.
-- ═══════════════════════════════════════════════════════════════════════════

BEGIN;

-- ── 1–3. Columns ─────────────────────────────────────────────────────────────
ALTER TABLE public.syllabus_templates
  ADD COLUMN IF NOT EXISTS special_section_title        text,
  ADD COLUMN IF NOT EXISTS special_section_html         text,
  ADD COLUMN IF NOT EXISTS special_section_carried_from text;

COMMENT ON COLUMN public.syllabus_templates.special_section_title IS
  'Heading for the optional special section. NULL/blank prints as '
  '"Special Notes for This Course".';

COMMENT ON COLUMN public.syllabus_templates.special_section_html IS
  'Optional formatted section printed after Course Information. A cleaned '
  'subset of HTML (p, br, strong, em, u, h3, span.rt-large, ul, ol, li, a) '
  'written and re-cleaned by src/lib/richText.js. NULL/blank = no section.';

COMMENT ON COLUMN public.syllabus_templates.special_section_carried_from IS
  'Source semester when the special section was carried over by a copy and '
  'has not been reviewed yet. NULL = nothing to review.';


-- ── 4. Verification ──────────────────────────────────────────────────────────
-- Expect: three rows under "column" (all text, nullable YES), then one
-- "totals" row where with_special_section = 0 and needs_review = 0.
SELECT sort_order, kind, name, detail
FROM (
  SELECT
    0 AS sort_order,
    'column' AS kind,
    c.column_name::text AS name,
    c.data_type || ', nullable ' || c.is_nullable AS detail
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'syllabus_templates'
    AND c.column_name IN ('special_section_title', 'special_section_html', 'special_section_carried_from')

  UNION ALL

  SELECT
    1,
    'totals',
    'syllabus_templates',
    count(*) || ' syllabi; with_special_section = '
      || count(*) FILTER (WHERE coalesce(special_section_html, '') <> '')
      || '; needs_review = '
      || count(*) FILTER (WHERE special_section_carried_from IS NOT NULL)
  FROM public.syllabus_templates
) v
ORDER BY sort_order, name;

ROLLBACK;
-- COMMIT;

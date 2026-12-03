-- Migration: Auto-complete past festivals (e.g. Diwali Special 2026 on 21 Nov 2026)
-- and deactivate & detach finished festival dishes (e.g. Kakara Pitha) so they remain
-- archived and reusable for future festivals or standard menu categories.

BEGIN;

-- 1. Mark any active festival collection whose festival_date ended (11:59:59 PM IST) as completed
UPDATE public.festive_events
SET status = 'completed',
    updated_at = NOW()
WHERE status = 'active'
  AND (festival_date::timestamp + INTERVAL '23 hours 59 minutes 59.999 seconds') AT TIME ZONE 'Asia/Kolkata' < NOW();

-- 2. Deactivate, zero outlet stock, and detach dishes still linked to completed/expired events
WITH completed_events AS (
  SELECT id
  FROM public.festive_events
  WHERE status = 'completed'
     OR (festival_date::timestamp + INTERVAL '23 hours 59 minutes 59.999 seconds') AT TIME ZONE 'Asia/Kolkata' < NOW()
)
UPDATE public.products p
SET active = false,
    availability_mode = 'normal',
    festive_event_id = NULL,
    max_booking_quantity = NULL,
    outlets = COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_set(
            jsonb_set(elem, '{inStock}', 'false'::jsonb, true),
            '{portionsLeft}',
            '0'::jsonb,
            true
          )
        )
        FROM jsonb_array_elements(COALESCE(p.outlets, '[]'::jsonb)) AS elem
      ),
      '[]'::jsonb
    ),
    updated_at = NOW()
WHERE p.festive_event_id IN (SELECT id FROM completed_events);

-- 3. Deactivate legacy unlinked utsav_specials dishes (such as Kakara Pitha from Diwali 2026)
--    that were already detached when pre-booking closed prior to post-festival automation
UPDATE public.products p
SET active = false,
    availability_mode = 'normal',
    festive_event_id = NULL,
    max_booking_quantity = NULL,
    outlets = COALESCE(
      (
        SELECT jsonb_agg(
          jsonb_set(
            jsonb_set(elem, '{inStock}', 'false'::jsonb, true),
            '{portionsLeft}',
            '0'::jsonb,
            true
          )
        )
        FROM jsonb_array_elements(COALESCE(p.outlets, '[]'::jsonb)) AS elem
      ),
      '[]'::jsonb
    ),
    updated_at = NOW()
WHERE p.active = true
  AND p.festive_event_id IS NULL
  AND p.category IN ('utsav_specials', 'utsav-specials')
  AND p.availability_mode = 'normal'
  AND EXISTS (
    SELECT 1
    FROM public.festive_events fe
    WHERE (fe.status = 'completed'
       OR (fe.festival_date::timestamp + INTERVAL '23 hours 59 minutes 59.999 seconds') AT TIME ZONE 'Asia/Kolkata' < NOW())
      AND p.updated_at <= ((fe.festival_date::timestamp + INTERVAL '23 hours 59 minutes 59.999 seconds') AT TIME ZONE 'Asia/Kolkata')
  );

COMMIT;

-- Defense in depth for posts with an explicit editorial hold marker.
-- Preserve all existing data. No update, deletion, or change to privileges.
-- The service role can read a held record; readers cannot.
create policy "Hide editorial holds from public readers"
  on public.articles as restrictive for select to anon, authenticated
  using (
    title !~* $hold$(?n)^[[:blank:]]*(>[[:blank:]]*)?(\*\*)?\[[[:blank:]]*HOLD[[:blank:]]*([:\]]|$)$hold$
    and summary !~* $hold$(?n)^[[:blank:]]*(>[[:blank:]]*)?(\*\*)?\[[[:blank:]]*HOLD[[:blank:]]*([:\]]|$)$hold$
  );

-- NOT VALID avoids rewriting or deleting any legacy row. New writes cannot
-- mark held copy as published; an editor can still move a legacy row to draft.
alter table public.articles add constraint articles_no_published_editorial_hold check (
  status <> 'published' or (
    title !~* $hold$(?n)^[[:blank:]]*(>[[:blank:]]*)?(\*\*)?\[[[:blank:]]*HOLD[[:blank:]]*([:\]]|$)$hold$
    and summary !~* $hold$(?n)^[[:blank:]]*(>[[:blank:]]*)?(\*\*)?\[[[:blank:]]*HOLD[[:blank:]]*([:\]]|$)$hold$
  )
) not valid;

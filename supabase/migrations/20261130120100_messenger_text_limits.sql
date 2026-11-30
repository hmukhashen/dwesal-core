-- Its own migration: a new enum value can't be used in the transaction that
-- added it.
set check_function_bodies = off;

CREATE OR REPLACE FUNCTION public.text_limit(service public.service, type text)
 RETURNS integer
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case
    when type = 'comment' then case service
      when 'tiktok' then 1200
      when 'messenger' then 8000
    end
    when type not in ('text', 'file') then null
    else case service
      when 'whatsapp' then case type when 'file' then 1024 else 4096 end
      when 'instagram' then 1000
      when 'tiktok' then 6000
      when 'messenger' then 2000
      when 'slack' then 40000
      when 'whatsapp-web' then 65536
    end
  end;
$function$
;

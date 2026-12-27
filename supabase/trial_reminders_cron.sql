-- ============================================================
--  Trial reminder emails — the once-a-day trigger
--  NOT a migration: run it by hand in Supabase → SQL Editor on
--  project oedkofmpwmlpscsowqdo, and only AFTER the updated
--  send-trial-reminders Edge Function has deployed.
--
--  Nothing to fill in: it reuses the Vault secrets already saved for the
--  scheduled message sender (sched_project_id, sched_anon_key,
--  sched_cron_secret).
--
--  Safe to run twice: the job is updated in place, not duplicated.
-- ============================================================

select cron.schedule(
  'send-trial-reminders',
  '0 15 * * *',   -- daily at 15:00 UTC (9 AM Chicago in winter, 10 AM in summer)
  $$
  select net.http_post(
    url := 'https://' || (select decrypted_secret from vault.decrypted_secrets where name = 'sched_project_id')
           || '.supabase.co/functions/v1/send-trial-reminders',
    headers := jsonb_build_object(
      'Content-Type',  'application/json',
      'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sched_anon_key'),
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'sched_cron_secret')
    ),
    body := '{}'::jsonb
  );
  $$
);

-- ── Check it worked (you should see send-trial-reminders, active = true) ──
-- select jobid, jobname, schedule, active from cron.job;

-- ── See recent runs ("succeeded" only means the request was sent) ──
-- select * from cron.job_run_details
-- where jobid = (select jobid from cron.job where jobname = 'send-trial-reminders')
-- order by start_time desc limit 5;

-- ── See the function's reply ──
-- The every-minute message sender's replies are in this table too. The trial
-- reminder reply looks like {"checked":1,"sent":1,"failed":0}. Look within a few
-- minutes of the run, or raise the limit; old replies are cleared after hours.
-- select id, status_code, content, error_msg, created
-- from net._http_response order by created desc limit 5;

-- ── Run it once right now (sends REAL emails to anyone due a reminder) ──
-- select net.http_post(
--   url := 'https://' || (select decrypted_secret from vault.decrypted_secrets where name = 'sched_project_id')
--          || '.supabase.co/functions/v1/send-trial-reminders',
--   headers := jsonb_build_object(
--     'Content-Type',  'application/json',
--     'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'sched_anon_key'),
--     'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'sched_cron_secret')
--   ),
--   body := '{}'::jsonb
-- );

-- ── To pause ──
-- select cron.unschedule('send-trial-reminders');

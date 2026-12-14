-- Run against an isolated database after replaying migrations. All fixtures roll back.
begin;

insert into public.teams (id, name) values
  ('12345678-0000-4000-8000-000000000001', 'Scheduling test'),
  ('12345678-0000-4000-8000-000000000002', 'Other workspace');
insert into public.users (id, auth_user_id, email) values
  ('22345678-0000-4000-8000-000000000001', 'segment-owner', 'owner@segment.example.test'),
  ('22345678-0000-4000-8000-000000000002', 'segment-colleague', 'colleague@segment.example.test'),
  ('22345678-0000-4000-8000-000000000003', 'segment-admin', 'admin@segment.example.test');
insert into public.team_memberships (team_id, user_id, role) values
  ('12345678-0000-4000-8000-000000000001', '22345678-0000-4000-8000-000000000001', 'member'),
  ('12345678-0000-4000-8000-000000000001', '22345678-0000-4000-8000-000000000002', 'member'),
  ('12345678-0000-4000-8000-000000000001', '22345678-0000-4000-8000-000000000003', 'admin');
insert into meetings (id, team_id, owner_user_id, title, platform)
values ('32345678-0000-4000-8000-000000000001','12345678-0000-4000-8000-000000000001',
        '22345678-0000-4000-8000-000000000001','RLS test','zoom');
insert into transcript_jobs (id,meeting_id) values
  ('42345678-0000-4000-8000-000000000001','32345678-0000-4000-8000-000000000001');
set local role tape_authenticated;
select set_config('request.jwt.claims','{"sub":"segment-owner"}',true);
insert into transcript_segments (meeting_id,job_id,start_ms,text)
values ('32345678-0000-4000-8000-000000000001','42345678-0000-4000-8000-000000000001',0,'sample');
select set_config('request.jwt.claims','{"sub":"segment-colleague"}',true);
do $$ begin
  if exists (select 1 from transcript_segments where text='sample') then raise exception 'unshared read'; end if;
end $$;
reset role;
insert into meeting_access (meeting_id,user_id,role) values
  ('32345678-0000-4000-8000-000000000001','22345678-0000-4000-8000-000000000002','shared');
set local role tape_authenticated;
do $$ begin
  if not exists (select 1 from transcript_segments where text='sample') then raise exception 'missing shared read'; end if;
  update transcript_segments set text='forbidden' where text='sample';
  if found then raise exception 'viewer update'; end if;
  delete from transcript_segments where text='sample';
  if found then raise exception 'viewer delete'; end if;
  begin
    insert into transcript_segments (meeting_id,job_id,start_ms,text)
    values ('32345678-0000-4000-8000-000000000001','42345678-0000-4000-8000-000000000001',1,'forbidden');
    raise exception 'viewer insert';
  exception when insufficient_privilege then null;
  end;
end $$;
select set_config('request.jwt.claims','{"sub":"segment-admin"}',true);
do $$ begin
  update transcript_segments set text='edited' where text='sample';
  if not found then raise exception 'admin update'; end if;
  delete from transcript_segments where text='edited';
  if not found then raise exception 'admin delete'; end if;
end $$;
rollback;

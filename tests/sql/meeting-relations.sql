-- Run after migration replay on an isolated database. Fixtures roll back.
begin;

create function pg_temp.assert_true(ok boolean, message text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then raise exception '%', message; end if;
end
$$;

insert into teams (id, name) values
  ('10000000-0000-4000-8000-000000000001', 'Relations test'),
  ('10000000-0000-4000-8000-000000000002', 'Other workspace');
insert into users (id, auth_user_id, email) values
  ('20000000-0000-4000-8000-000000000001', 'relations-owner', 'owner@example.test'),
  ('20000000-0000-4000-8000-000000000002', 'relations-participant', 'participant@example.test'),
  ('20000000-0000-4000-8000-000000000003', 'relations-reader', 'reader@example.test');
insert into team_memberships (team_id, user_id, role) values
  ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'owner'),
  ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002', 'member'),
  ('10000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000003', 'member');
insert into meetings (id, team_id, owner_user_id, title, platform) values
  ('30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
   '20000000-0000-4000-8000-000000000001', 'Shared source', 'google_meet'),
  ('30000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001',
   '20000000-0000-4000-8000-000000000001', 'Private target', 'google_meet'),
  ('30000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000002',
   '20000000-0000-4000-8000-000000000001', 'Other workspace meeting', 'google_meet');
insert into meeting_access (meeting_id, user_id, role) values
  ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000002', 'attendee'),
  ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000003', 'shared'),
  ('30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002', 'shared');

set local role tape_authenticated;
select set_config('request.jwt.claims', '{"sub":"relations-owner"}', true);
select pg_temp.assert_true(
  app_private.can_edit_meeting_relations('10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001'),
  'Owner should be able to edit relations'
);

do $$
begin
  insert into meeting_relation_links (team_id, meeting_a_id, meeting_b_id, created_by_user_id)
  values ('10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001',
          '30000000-0000-4000-8000-000000000003', '20000000-0000-4000-8000-000000000001');
  raise exception 'A relation cannot cross workspaces';
exception when insufficient_privilege then null;
end
$$;

select set_config('request.jwt.claims', '{"sub":"relations-participant"}', true);
select pg_temp.assert_true(
  app_private.can_edit_meeting_relations('10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001'),
  'A workspace participant should be able to edit relations'
);
insert into meeting_relation_links (team_id, meeting_a_id, meeting_b_id, created_by_user_id)
values ('10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001',
        '30000000-0000-4000-8000-000000000002', '20000000-0000-4000-8000-000000000002')
on conflict do nothing;

select set_config('request.jwt.claims', '{"sub":"relations-reader"}', true);
select pg_temp.assert_true(
  not app_private.can_edit_meeting_relations('10000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001'),
  'A shared reader cannot edit relations'
);
select pg_temp.assert_true(
  not exists (select 1 from meeting_relation_links)
    and not app_private.can_read_meeting('30000000-0000-4000-8000-000000000002'),
  'Linking must preserve private meeting access'
);

select set_config('request.jwt.claims', '{"sub":"relations-participant"}', true);
with removed as (
  delete from meeting_relation_links returning id
) select pg_temp.assert_true((select count(*) = 1 from removed), 'Participant should be able to remove the relation');
select pg_temp.assert_true(
  app_private.can_read_meeting('30000000-0000-4000-8000-000000000002'),
  'Removing the relation must preserve an independent share'
);

rollback;

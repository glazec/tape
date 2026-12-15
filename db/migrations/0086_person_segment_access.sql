-- Colleagues can associate followups with a speaker without reading a
-- transcript they cannot open. Only the server profile generator needs text.
create function app_private.person_segment_references(target_person uuid, meeting_ids uuid[])
returns table (id uuid, "meetingId" uuid, names text[])
language sql stable security definer set search_path = pg_catalog, public as $$
  select s.id, s."meetingId", s.names
  from app_private.person_team_segments(target_person, meeting_ids, true) s
$$;
revoke all on function app_private.person_segment_references(uuid, uuid[]) from public, tape_mcp;
grant execute on function app_private.person_segment_references(uuid, uuid[]) to tape_authenticated;
revoke all on function app_private.person_team_segments(uuid, uuid[], boolean)
  from public, tape_authenticated, tape_mcp;

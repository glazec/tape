-- Never publish unverified objects. Their cleanup manifest must survive both
-- meeting deletion and a worker stopping between a PUT and its readback.
create table app_private.pending_archive_files (
  meeting_id uuid not null,
  bucket text not null,
  object_key text not null,
  primary key (meeting_id, bucket, object_key)
);
revoke all on app_private.pending_archive_files from public, tape_authenticated, tape_mcp;

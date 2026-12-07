CREATE OR REPLACE FUNCTION app_private.person_name_key(label text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN label IS NULL OR btrim(label) = '' THEN NULL
    WHEN btrim(label) ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' THEN NULL
    WHEN btrim(label) ~* '^(speaker[[:space:]]*[0-9]+|speaker [a-z]( · ai inferred)?|unknown speaker|unknown|guest|participant)$' THEN NULL
    ELSE nullif(btrim(regexp_replace(regexp_replace(lower(btrim(label)), '[._-]+', ' ', 'g'), '[[:space:]]+', ' ', 'g')), '')
  END
$$;
--> statement-breakpoint
CREATE FUNCTION app_private.move_manual_speaker_segment(
  target_meeting uuid, target_segment uuid, source_group uuid, source_revision integer,
  destination_group uuid, destination_revision integer
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  anchor public.transcript_segments;
  original public.meeting_speakers;
  destination public.meeting_speakers;
BEGIN
  IF NOT app_private.can_manage_speaker(target_meeting) THEN
    RAISE EXCEPTION 'Meeting not found' USING ERRCODE = '42501';
  END IF;

  -- Serialize with both transcript replacement and other speaker edits.
  PERFORM pg_advisory_xact_lock(hashtextextended('recording-timeline:' || target_meeting::text, 0));
  PERFORM 1 FROM public.meetings WHERE id = target_meeting FOR UPDATE;
  SELECT s.* INTO anchor FROM public.transcript_segments s
    JOIN public.transcript_jobs j ON j.id = s.job_id AND j.provider = 'manual'
    WHERE s.id = target_segment AND s.meeting_id = target_meeting
      AND j.id IN (SELECT app_private.speaker_current_jobs(target_meeting))
    FOR UPDATE OF s;
  SELECT * INTO original FROM public.meeting_speakers
    WHERE id = anchor.meeting_speaker_id FOR UPDATE;
  SELECT * INTO destination FROM public.meeting_speakers
    WHERE id = destination_group AND job_id = anchor.job_id AND meeting_id = target_meeting FOR UPDATE;

  IF anchor.id IS NULL OR original.id IS DISTINCT FROM source_group OR original.revision IS DISTINCT FROM source_revision
    OR destination.id IS NULL OR destination.revision IS DISTINCT FROM destination_revision THEN
    RAISE EXCEPTION 'Refresh transcript before editing this speaker' USING ERRCODE = '40001';
  END IF;
  IF original.id = destination.id THEN
    RAISE EXCEPTION 'Choose a different speaker' USING ERRCODE = '22023';
  END IF;

  UPDATE public.transcript_segments SET meeting_speaker_id = destination.id WHERE id = anchor.id;
  UPDATE public.meeting_speakers SET revision = revision + 1, updated_at = now() WHERE id IN (original.id, destination.id);
  UPDATE public.meetings SET attribution_revision = attribution_revision + 1 WHERE id = target_meeting;
  INSERT INTO public.meeting_speaker_changes(meeting_id, actor_user_id, metadata)
    VALUES (target_meeting, app_private.current_user_id(), jsonb_build_object(
      'previousMeetingSpeakerId', original.id, 'meetingSpeakerId', destination.id,
      'previousPersonId', original.person_id, 'personId', destination.person_id,
      'segmentIds', jsonb_build_array(anchor.id), 'previousDisplayName', original.display_name,
      'previousRevision', original.revision
    ));

  RETURN jsonb_build_object('updated', true, 'person', NULL, 'segments', coalesce((
    SELECT jsonb_agg(row_to_json(d)) FROM app_private.speaker_display(target_meeting, true) d
    WHERE d."meetingSpeakerId" IN (original.id, destination.id)
  ), '[]'::jsonb));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.move_manual_speaker_segment(uuid, uuid, uuid, integer, uuid, integer) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION app_private.move_manual_speaker_segment(uuid, uuid, uuid, integer, uuid, integer) TO tape_authenticated;

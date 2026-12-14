-- FOR ALL also applies to SELECT, evaluating can_write_meeting per segment
-- even though meeting_child_read already includes every writer.
DROP POLICY meeting_child_write ON public.transcript_segments;
--> statement-breakpoint
CREATE POLICY meeting_child_insert ON public.transcript_segments
  FOR INSERT TO tape_authenticated
  WITH CHECK (app_private.can_write_meeting(meeting_id));
--> statement-breakpoint
CREATE POLICY meeting_child_update ON public.transcript_segments
  FOR UPDATE TO tape_authenticated
  USING (app_private.can_write_meeting(meeting_id))
  WITH CHECK (app_private.can_write_meeting(meeting_id));
--> statement-breakpoint
CREATE POLICY meeting_child_delete ON public.transcript_segments
  FOR DELETE TO tape_authenticated
  USING (app_private.can_write_meeting(meeting_id));

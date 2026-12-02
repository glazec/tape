CREATE TABLE "meeting_relation_exclusions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"meeting_id" uuid NOT NULL,
	"excluded_key" text NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "meeting_relation_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"meeting_a_id" uuid NOT NULL,
	"meeting_b_id" uuid NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_relation_links_ordered_pair_check" CHECK ("meeting_relation_links"."meeting_a_id" < "meeting_relation_links"."meeting_b_id")
);
--> statement-breakpoint
CREATE TABLE "meeting_series_bridges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"team_id" uuid NOT NULL,
	"left_key" text NOT NULL,
	"right_key" text NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "meeting_series_bridges_ordered_pair_check" CHECK ("meeting_series_bridges"."left_key" < "meeting_series_bridges"."right_key")
);
--> statement-breakpoint
ALTER TABLE "meeting_relation_exclusions" ADD CONSTRAINT "meeting_relation_exclusions_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_relation_exclusions" ADD CONSTRAINT "meeting_relation_exclusions_meeting_id_meetings_id_fk" FOREIGN KEY ("meeting_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_relation_exclusions" ADD CONSTRAINT "meeting_relation_exclusions_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_relation_links" ADD CONSTRAINT "meeting_relation_links_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_relation_links" ADD CONSTRAINT "meeting_relation_links_meeting_a_id_meetings_id_fk" FOREIGN KEY ("meeting_a_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_relation_links" ADD CONSTRAINT "meeting_relation_links_meeting_b_id_meetings_id_fk" FOREIGN KEY ("meeting_b_id") REFERENCES "public"."meetings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_relation_links" ADD CONSTRAINT "meeting_relation_links_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_series_bridges" ADD CONSTRAINT "meeting_series_bridges_team_id_teams_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."teams"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "meeting_series_bridges" ADD CONSTRAINT "meeting_series_bridges_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_relation_exclusions_team_meeting_key_unique" ON "meeting_relation_exclusions" USING btree ("team_id","meeting_id","excluded_key");--> statement-breakpoint
CREATE INDEX "meeting_relation_exclusions_team_meeting_index" ON "meeting_relation_exclusions" USING btree ("team_id","meeting_id");--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_relation_links_team_pair_unique" ON "meeting_relation_links" USING btree ("team_id","meeting_a_id","meeting_b_id");--> statement-breakpoint
CREATE INDEX "meeting_relation_links_team_a_index" ON "meeting_relation_links" USING btree ("team_id","meeting_a_id");--> statement-breakpoint
CREATE INDEX "meeting_relation_links_team_b_index" ON "meeting_relation_links" USING btree ("team_id","meeting_b_id");--> statement-breakpoint
CREATE UNIQUE INDEX "meeting_series_bridges_team_pair_unique" ON "meeting_series_bridges" USING btree ("team_id","left_key","right_key");--> statement-breakpoint
CREATE INDEX "meeting_series_bridges_team_index" ON "meeting_series_bridges" USING btree ("team_id");
--> statement-breakpoint
CREATE FUNCTION app_private.can_edit_meeting_relations(target_team uuid, target_meeting uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    app_private.is_internal_member(target_team)
    AND app_private.can_read_meeting(target_meeting)
    AND EXISTS (
      SELECT 1
      FROM public.meetings AS m
      JOIN public.users AS u ON u.id = app_private.current_user_id()
      LEFT JOIN public.calendar_events AS ce ON ce.id = m.calendar_event_id
      WHERE m.id = target_meeting
        AND m.team_id = target_team
        AND m.status <> 'cancelled'
        AND (
          app_private.can_write_meeting(m.id)
          OR EXISTS (
            SELECT 1
            FROM public.meeting_attendees AS attendee
            WHERE attendee.meeting_id = m.id
              AND lower(btrim(attendee.email)) = lower(u.email)
          )
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(ce.attendee_emails) = 'array'
                THEN ce.attendee_emails ELSE '[]'::jsonb END
            ) AS attendee(email)
            WHERE lower(btrim(attendee.email)) = lower(u.email)
          )
          OR EXISTS (
            SELECT 1
            FROM public.meeting_access AS access
            WHERE access.meeting_id = m.id
              AND access.user_id = u.id
              AND access.revoked_at IS NULL
              AND access.role IN ('owner', 'admin', 'attendee')
          )
        )
    );
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION app_private.can_edit_meeting_relations(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_private.can_edit_meeting_relations(uuid, uuid) TO tape_authenticated;
--> statement-breakpoint
ALTER TABLE public.meeting_relation_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meeting_relation_links FORCE ROW LEVEL SECURITY;
ALTER TABLE public.meeting_relation_exclusions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meeting_relation_exclusions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.meeting_series_bridges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.meeting_series_bridges FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON public.meeting_relation_links, public.meeting_relation_exclusions, public.meeting_series_bridges FROM PUBLIC, tape_authenticated, tape_mcp;
GRANT SELECT, INSERT, DELETE ON public.meeting_relation_links, public.meeting_series_bridges TO tape_authenticated;
GRANT SELECT, INSERT ON public.meeting_relation_exclusions TO tape_authenticated;
--> statement-breakpoint
CREATE POLICY meeting_relation_links_read ON public.meeting_relation_links FOR SELECT TO tape_authenticated
USING (
  app_private.is_internal_member(team_id)
  AND EXISTS (SELECT 1 FROM public.meetings WHERE id = meeting_a_id AND meetings.team_id = meeting_relation_links.team_id)
  AND EXISTS (SELECT 1 FROM public.meetings WHERE id = meeting_b_id AND meetings.team_id = meeting_relation_links.team_id)
);
CREATE POLICY meeting_relation_links_insert ON public.meeting_relation_links FOR INSERT TO tape_authenticated
WITH CHECK (
  created_by_user_id = app_private.current_user_id()
  AND EXISTS (SELECT 1 FROM public.meetings WHERE id = meeting_a_id AND meetings.team_id = meeting_relation_links.team_id)
  AND EXISTS (SELECT 1 FROM public.meetings WHERE id = meeting_b_id AND meetings.team_id = meeting_relation_links.team_id)
  AND (app_private.can_edit_meeting_relations(team_id, meeting_a_id) OR app_private.can_edit_meeting_relations(team_id, meeting_b_id))
);
CREATE POLICY meeting_relation_links_delete ON public.meeting_relation_links FOR DELETE TO tape_authenticated
USING (app_private.can_edit_meeting_relations(team_id, meeting_a_id) OR app_private.can_edit_meeting_relations(team_id, meeting_b_id));
CREATE POLICY meeting_relation_exclusions_read ON public.meeting_relation_exclusions FOR SELECT TO tape_authenticated
USING (
  app_private.is_internal_member(team_id)
  AND EXISTS (SELECT 1 FROM public.meetings WHERE id = meeting_id AND meetings.team_id = meeting_relation_exclusions.team_id)
);
CREATE POLICY meeting_relation_exclusions_insert ON public.meeting_relation_exclusions FOR INSERT TO tape_authenticated
WITH CHECK (
  app_private.is_internal_member(team_id)
  AND created_by_user_id = app_private.current_user_id()
  AND EXISTS (SELECT 1 FROM public.meetings WHERE id = meeting_id AND meetings.team_id = meeting_relation_exclusions.team_id)
);
CREATE POLICY meeting_series_bridges_read ON public.meeting_series_bridges FOR SELECT TO tape_authenticated
USING (app_private.is_internal_member(team_id));
CREATE POLICY meeting_series_bridges_insert ON public.meeting_series_bridges FOR INSERT TO tape_authenticated
WITH CHECK (app_private.is_internal_member(team_id) AND created_by_user_id = app_private.current_user_id());
CREATE POLICY meeting_series_bridges_delete ON public.meeting_series_bridges FOR DELETE TO tape_authenticated
USING (app_private.is_internal_member(team_id));

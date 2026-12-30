# Tape Product

Web sign in lasts 180 days from login and survives deployments with the same database, public origin, and signing secret. Signing out revokes the current session. Existing valid Neon sessions migrate after server verification, preserving user identity. Browser dashboard failures preserve the session and offer Retry. Meeting links return to the requested meeting after authentication. Sharing accepts any valid email, including people who have never signed in; suggestions combine connected organizations and prior recipients. Desktop device sessions also last 180 days from login, using a separate device credential that persists across deployments. Desktop launch and browser callbacks open the recorder window. Desktop status checks run during permission setup and distinguish expired sessions from connection failures.

## Users

Internal investors and team operators who need to capture, review, search, share, correct, and follow up on meetings quickly. They should not need technical knowledge of capture, transcription, storage, or background processing systems.

Tape supports three access modes:

1. Workspace members can create and review meetings.
2. Team administrators can manage workspace identity, sharing defaults, bot identity, and transcription vocabulary.
3. Shared only users can read meetings explicitly shared with them but cannot create or manage meetings.

## Product Purpose

Turn meetings into dependable team memory. Success means colleagues can understand meeting status, find the right conversation, review the original record, correct it, share it safely, and recover failed capture without learning the underlying systems.

Deleting a meeting removes access and records pending bot cancellation and media cleanup in the same transaction. A failed deletion leaves files intact. A completed deletion stays in effect across retries, calendar sync and history repair for that occurrence. A later occurrence can still be scheduled.

Calendar resync keeps recent event capture in the foreground and checks Google Calendar events, including events never imported, with no meeting record from the past 30 days in the background. Current Google details determine eligibility. Past meetings with a supported conferencing link, location, or at least two distinct participant emails become missed records; deleted events, all day events, excluded invitations, and events without any of these meeting details are skipped. Existing meeting recordings and statuses are preserved.

## Current Workflows

1. Add a Google Meet or Zoom link and send the meeting bot.
2. Connect Google Calendar for automatic Google Meet and Zoom capture and repair, while Microsoft Teams meetings stay visible and prompt local recording.

   Timed invitations with at least two distinct participant emails also create local recording meetings when both the meeting link and location are missing.
   Events with a physical location are classified as in person even when they include a meeting link. They use location reminders instead of scheduled meeting bots. A conference URL or a virtual location label such as “Online” does not count as a physical location.

   Flight itineraries titled like “Flight to Newark (UA 274)” and reservations
   titled like “Reservation at Blue Blossom” are excluded from calendar meeting
   creation. Previously imported scheduled or missed in person itineraries and
   reservations are hidden from the meeting library; recorded meetings remain visible.
3. Upload audio or video by choosing files or dragging them into the recording upload area, paste a transcript, or record on a phone. Multiple audio files keep their selection order.
4. Use the macOS recorder for in-person meetings, ad hoc calls, and any meeting cloud capture misses.
5. Search the meeting library by title, participant, entity, or transcript text.
6. Query the archive or upload a local audio meeting at a chosen time from an outside assistant over the MCP server, scoped to the caller's access and meeting creation rights. MCP Apps can show a conclusion with expandable meeting citations. Inside a meeting, select actions for an email draft or questions for one new research conversation. The host handles conversation creation. Selection never changes shared task status.
7. Review synchronized audio, transcript, speakers, translation, and captured screen share images.
8. Export transcript text, audio, and meeting images.
9. Share a transcript with workspace members or named external colleagues, optionally including past and future meetings in the same related series. When a transcript finishes, the meeting is also shared automatically with the workspace members the bot heard speak, recognized by the email the meeting platform reports or by a name that matches exactly one member or remembered speaker. This covers instant meetings that have no calendar invitees; external participants are never shared automatically.
10. Review remaining workspace credit and personal or organization provider consumption across useful time periods from Team settings.
11. Start a personal workspace with any Google account and use up to $5 of included provider credit.

12. With email delivery configured, Tape sends the owner one email with eligible internal participants in CC (BCC for an external owner). It includes AI generated notes and the complete original transcript as separate TXT attachments. Tape waits for every audio part to finish. An appended part updates attachments if the message has not been submitted for delivery. Translation requests do not send email.
13. Pasted and uploaded transcripts follow the same completion rules as recordings. Once the text is saved, the user can read it while eligible speaker recognition runs. Tape schedules followup, enrichment, updates for linked people, participant sharing and the completion email without requiring a page visit. Only existing eligible calendar and call participants qualify. Explicitly revoked access stays revoked. No older import is replayed.
13. Write private personal notes on any accessible meeting before, during, or after recording. Each reader has their own note; sharing a meeting does not share these notes. Notes store Markdown, with Write and Preview controls for headings, emphasis, lists, links, code, and tables. Pasted HTML tables and tab separated spreadsheet rows convert to Markdown. Clipboard images appear between text blocks with a saved display width and an enlarged view. Image reads require both meeting access and a current reference in the reader’s saved note. Removing that reference revokes the link even for the author. The private object remains available for Undo until meeting cleanup.

14. Generate a compact AI followup for a completed meeting: explicit next actions in To do list, offers or needs in Dynamic without repeating tasks, and each distinct material open question in Potential research, and active projects or developments in Ongoing projects. Use names instead of pronouns for actions, preserve team ownership, and link every item to transcript evidence. The model ranks questions by decision impact. Enabled meetings automatically start up to three distinct questions. Internal readers can start more questions in Tape without additional emails. Research lists current results from accessible workspace meetings and links back to each source. The copy icon copies its question, necessary meeting context, attributed excerpts and suggested evidence to collect as a standalone AI research prompt. Confirm successful copying with a toast and report clipboard failures truthfully. Generate one shared result for the current source; readers can view and copy it in their personal default language. Translations preserve items, names and citations. Legacy summaries without research remain available. Potential connections includes people, organizations, teams and projects grouped by the speaker who described the relationship. Distinguish knowing, working with, meeting, introductions, discussions, reviews, investments and mentions; preserve missing identity fields and exact transcript evidence. Do not infer willingness to introduce or personal contact from a project mention. Connection groups follow speaker corrections, including single segment corrections and failed save rollback. Connection fingerprints ignore speaker labels but still invalidate changed content, timestamps, titles or visible meeting composition. Older summaries remain readable until regenerated; other followup sections retain their source invalidation rules. When automatic research is configured, show progress beside each question and let meeting readers open the saved report from its two sentence answer.

Show identified internal speakers after external or unknown speakers. Determine organization membership from an unambiguous participant email and configured domains, never a first name. Mutual is a user confirmation of an established relationship on both sides; generated output cannot confirm it. Managers can correct identity, description, relationship, mutual status and speaker attribution independently of the transcript. Preserve corrections across reloads, speaker renames and regeneration for unchanged source content. Reject concurrent overwrites and keep failed drafts available.

Personal notes accept `@now` followed by Space to capture a moment, or explicit `[mm:ss]` and `[hh:mm:ss]` playback times. A pending Moment stores its source meeting and capture instant until recording timing covers that instant; missing timing and recording gaps are never converted to guessed offsets. Clicking a resolved time focuses the transcript and plays available audio.

A single uploaded recording stays local during preview. Filename date suggestions disclose assumed years and timezone; modification and embedded creation dates are clues that may reflect copying or export. The user edits the time and explicitly selects a nearby synced calendar meeting or creates a new meeting. Occupied or busy calendar meetings cannot receive this import. The existing Replace audio action remains separate. Multiple audio imports retain their existing playback order and new meeting flow.

Questions in personal notes are answered inline from the current meeting transcript after a typing pause. Keep multiple question and answer pairs together, allow direct answer editing with autosave, preserve user corrections, and distinguish missing information from stated facts. Generated answers remain private alongside the note.

## Brand Personality

Calm, direct, trustworthy. The interface should feel like a focused internal tool that handles complexity for the user.

## Anti-references

Dense administration panels, exposed implementation identifiers, decorative analytics, repeated explanatory copy, generated intelligence presented as source truth, and interfaces that look healthy when backend work has failed.

## Design Principles

1. Put the common task first and reveal uncommon choices only when needed.
2. Group related actions into one clear workflow.
3. Use plain language and visible outcomes instead of technical metadata.
4. Let automation provide sensible defaults before asking the user to decide.
5. Make failures explicit and actionable.
6. Keep the transcript and captured media as the meeting record.
7. Enforce workspace and shared access consistently across web, exports, media, and MCP.

## Success Criteria

1. A colleague can find and open the right meeting quickly.
2. Meeting status matches the actual capture and transcription state.
3. Missing content leads to one clear recovery action.
4. Search, sharing, correction, and export work without exposing provider details.
5. Shared only users see only explicitly granted content and no owner actions.
6. Automated tests cover the web app, browser flows, macOS recorder, sidecar, and MCP server.
7. Cost summaries separate exact provider charges from published rate estimates without exposing another member's meeting details.
8. Public accounts receive isolated personal workspaces, while IOSG team members and other configured organization domains keep their shared workspace and unlimited credit.

## Not Product Goals

Tape is not a provider administration console, a general analytics dashboard, or a replacement for the original meeting record with unverified generated notes.

Meeting managers can replace an incorrect recording on a completed meeting through Replace audio in the meeting actions menu. The replacement stays on the same meeting, preserves its title and sharing, and queues a new transcript. Previous stored assets are retained; this is not a permanent media purge.

## Accessibility and Inclusion

Maintain keyboard access, visible focus states, semantic labels, sufficient contrast, and reduced motion compatibility. Do not rely on color alone to communicate state.

A person can connect multiple Google Calendar accounts without replacing other accounts. Verified work emails join configured organization workspaces as members. Company domains may share one workspace and one scheduled bot per meeting, while keeping domain specific bot names and avatars. Administrators edit only organizations they administer and may select the preferred bot for meetings involving multiple company domains.

## Organization context

A connected calendar account, company workspace, and bot identity are separate choices. Multiple accounts do not imply multiple bots. New bot requests require an explicit choice when multiple organization identities are available. Calendar automation retains the company preference for shared meetings. Other creation flows use the selected workspace; existing meeting actions retain the meeting’s workspace and access rules. Desktop pairing and MCP uploads ask for an organization when membership is ambiguous.

## Meeting continuity

The macOS recorder's panel headline is where Record saves. The calendar event is the default destination only while it is happening or within 30 minutes of its start, and only when its bot is not already recording; otherwise Record creates a new meeting and the event appears as a quiet Up next line that opens the selector. A destination picked before Record stays for 30 minutes. Automatic suggestions and missed bot alerts use personal meeting ownership or active calendar participant access with recording rights; workspace admin visibility alone does not qualify a meeting. The destination card opens a selector before and during capture, allowing the user to choose any writable meeting in the paired workspace or create a new meeting. Choosing a recent meeting resumes its record as another media segment, preserving prior audio and transcript. A confirmed destination stays attached to the capture until another selection is confirmed; stopping waits for an in flight destination change and freezes the destination and allows a new capture while the previous upload finishes.

The selector explains that changing the meeting applies to the entire current recording. It shows the event time or a clearly labelled creation date, transcript state, and unavailable recording destinations. A definite rejected selection keeps the confirmed destination; an uncertain network response requires confirmation. When the calendar event already has a recording bot, the panel says so and Record creates a separate new meeting. A missing recording API is a service availability failure, not a meeting conflict; the failure remains visible after calendar refresh and offers Retry recording. Stopped recordings retain named upload receipts and Open meeting links. Unresolved uploads and failures remain reachable ahead of completed receipts. Account changes clear these display details without discarding durable capture recovery.

Missing bot notifications offer an explicit Start recording action. Dismissing one does not record. The recorder asks whether the meeting ended when its captured call window closes, after 60 seconds of continuous silence beyond a scheduled end, or after 5 minutes of continuous silence for a meeting without an end time. Both audio sources must provide fresh quiet samples. End recording stops capture; Keep recording dismisses the prompt and snoozes reminders. If meeting capture already ended, Keep recording starts a new local segment for the same meeting. Silence alone never ends a recording.

Continue recording joins a new Zoom or Google Meet link under the existing meeting for strictly less than one hour after the actual last recording end. The scheduled calendar end does not extend this window. The prior bot name is reused, with no personal name or email input. New meetings use organization bot settings.

Merge meetings adds an existing meeting even while transcription is pending. Up to 20 sources can be added; nested combinations are not supported. Candidates must have the same workspace, owner, organization visibility, and active recipient roles. Sources retain their records, processing jobs, media, private notes, and access controls. Undo removes a merge relationship and restores the source in the library. Continuation sources stay part of their meeting.

Combined transcript sections remain useful while another source is processing. Note questions and exports include available readable parts; combined followups wait for all visible sources to finish. Sharing the destination alone does not share the sources. Replace audio is available on individual recordings, including original source pages.

Speaker correction supports email first or name first selection. A selected contact stays linked while its display name is edited. Intentional whole speaker name edits default to updating that contact's workspace preferred name; single line corrections require a separate choice to rename globally. Change person and Unlink retain the historical transcript label. Name only local corrections and contacts without email remain available.

Workspace people have permanent IDs and may have several explicitly associated meeting emails. Each confirmed invitation email identifies one profile per workspace. Assigning its email to another profile merges that profile into the existing email owner and redirects the old profile link. Email association confirms a user's choice, not mailbox ownership or meeting access. Existing transcripts receive stable groups without automatic person assignments. Only a meeting owner or workspace administrator who is an actual workspace member can manage these identities. Shared readers see permitted speaker labels without the contact directory or email metadata.

## Recording reliability

Started meetings remain visible while recording or processing is unresolved, including when provider notifications are delayed. A background check reconciles Recall bot state every five minutes for the past 30 days and repairs missing transcription dispatches. Already running, completed, or failed transcription jobs are not automatically submitted again. For a current asynchronous job with a trusted result ID, Tape can retrieve a completed transcript before the six hour timeout and use normal billing, sharing, and email rules once. If a current transcription job runs out of provider credits, the meeting detail asks the reader to have an admin top up transcription credits.

## Intel

Intel is a search workspace at `/intel`. History occupies the left sidebar. The main search bar accepts an intel selection, a confirmed person selection, pasted text, or a public HTTPS URL. Intel can be sorted by importance or recency; People can be filtered by name or meeting context. Intel and pasted content return potential interested recipients, excluding an intel item's source speaker. Person selections return ranked relevant people. Results can be selected to continue exploring.

Extraction distinguishes reported facts, anecdotes, plans, opinions, AI insights and numbers. It runs after transcript enrichment and through an hourly repair queue. The six month catalog treats two failed extractions of the same source and transcripts over the input limit as unavailable. A changed source is evaluated afresh. Only accessible meetings contribute to these counts. It is not rendered on the meeting page. Extraction references are checked deterministically and a separate model pass requires 0.90 semantic support before storing extracted intel. Search recommendations call Jev 1.14 directly through the Decisions API and receive a relevance score from 0 to 100, with no acceptance cutoff or request fulfillment tracking. Scores measure current sharing value, including explicit refusals, fulfilled needs and incompatible constraints; they are not calibrated interest probabilities. Results display a scale description with dated source and conflicting quotes directly, without a generated explanation. Identity, citation membership and access checks still apply.

Matching considers participant identities from personally accessible meetings in the past three calendar months and people with shared Person notes. Person notes can support matching without a recent meeting. Results cite them by author and date and link to the original note. Each receives its full dated meeting notes and current followup, including requests and offers, with full transcripts even when notes are present, so uncited requests and reversals remain available. No keyword retrieval excludes candidates. All scores, including zero, remain in descending order. Confirmed workspace person IDs combine histories; unlinked speaker groups remain separate even when display names or email labels match. Selected input identities can be explicitly combined. Private meeting notes belong to the caller. Shared Person notes are workspace evidence. Saved results recheck current source content and access.

Native fallback capture records Mac playback and microphone audio. The selected meeting window determines which content can appear in screenshots. Audio is recorded as mono AAC with microphone voice processing. Saved audio and screenshots resume interrupted uploads from completed parts. The current implementation and release verification boundary are documented in [recorder upload recovery](docs/recorder-upload-recovery.md).

## People

Every named speaker and participant opens a person page at `/people/:personId` for workspace colleagues (not external guests). Opening an unlinked speaker or participant creates and links the workspace person on first open, for people who can edit that meeting's speakers; it reuses a person with the same confirmed email or exact full name.

A person page is shared team knowledge. It draws on every workspace meeting with the person, including meetings the viewer cannot open; those appear with a lock and no link, and their transcripts stay closed. It shows how often the team meets the person (meetings, cadence, time together, their share of the talking, last and next meeting), time together per month for the past year, which colleagues meet them (meetings, time, last met), their to-dos, offers and needs, connections they mentioned, and every team meeting with them, grouped by day with an All meetings or With me filter.

Colleagues who can open a Person page can read and add shared notes. Each note has an author, date and direct link. Authors can edit or delete their own notes. Intel matches note content by the linked person’s workspace identity and keeps notes in search beyond the recent meeting window.

How to Build Trust shows dated guidance from completed, individually recorded meetings of up to five people. Guidance describes a named attendee other than the meeting owner, grounds the observation in that attendee's own line, and suggests how to handle a similar future interaction. The source meeting's access rules apply to every entry. The section appears once qualifying guidance has been generated and linked to the person's speaker identity.

Team members can click a status on the meeting or person page to cycle from To do to Done to Cancelled and back to To do. Both pages use the same saved status.

Linked external speakers also get a meeting history for ongoing projects, public topics they follow, personal preferences and ways to build trust. Tape extracts changed meetings incrementally. A repeat updates the last mention, and a material change adds a dated source. Historical imports preserve newer states. Each viewer sees evidence only from meetings they can open. Preference and trust require a meeting with at most five detected participants. Profile Refresh reviews up to four unprocessed or changed meetings per request.

When a meeting transcript finishes, Tape generates or refreshes the shared AI profile for each linked speaker outside the workspace. The profile draws on the team's first transcript with that person and up to eight recent transcripts from the past 90 days. Each line cites its transcript moment. Opening a person page also generates a missing profile. If no transcript has a speaker linked to the person, the page explains how to link one. Meeting rows show recording availability for past meetings the viewer can open. Export transcripts downloads one text file containing the available transcripts from accessible meetings with the person, including meetings beyond the page limit.

Merge duplicate records folds other records into the current person: meetings, emails and names move, old pages redirect, and Undo restores the latest merge. Merging needs a workspace admin or edit rights in every affected meeting. After a merge, new transcripts attribute speakers whose label is one of the person's full names or confirmed emails; lone first names and names remembered for two people never attribute automatically. Existing unlinked speakers are not relinked.

### Silent recordings

When a completed bot or local recording is confirmed silent, keep it available and skip automatic transcription and retries. Show “Silent recording” in the library. Meeting managers can choose “Transcribe anyway” on the meeting page or add another recording. Quiet speech, an inconclusive check, and explicit uploads continue through normal processing.

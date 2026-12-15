import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "pg";
import { randomUUID } from "node:crypto";
import { type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

vi.mock("@/lib/database-env", () => ({ databaseEnv: {} }));
vi.mock("@neondatabase/serverless", () => ({ neon: () => ({}) }));
vi.mock("drizzle-orm/neon-http", () => ({
  // Use the same transaction so the server-side reader sees uncommitted
  // fixtures, but exercise the role switch and the claims from the app.
  drizzle: () => ({
    execute: (statement: SQL) => new PgDialect().sqlToQuery(statement),
    batch: async (queries: { sql: string; params: unknown[] }[]) => {
      await db.query("savepoint profile_reader");
      try {
        await db.query("reset role");
        const results = [];
        for (const query of queries) results.push(await db.query(query.sql, query.params));
        return results;
      } finally {
        await db.query("rollback to savepoint profile_reader");
        await db.query("release savepoint profile_reader");
      }
    },
  }),
}));
vi.mock("@/db/client", async importOriginal => ({
  ...await importOriginal<typeof import("@/db/client")>(),
  db: { execute: (statement: SQL) => {
    const query = new PgDialect().sqlToQuery(statement);
    return db.query(query.sql, query.params);
  } },
}));
vi.mock("@/lib/meeting-followup-generation", () => ({
  getMeetingOwnerWorkspace: async () => ({ teamId: team, userId: owner, domain: "team.test" }),
}));
vi.mock("@/lib/provider-credit", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/provider-credit")>(),
  assertWorkspaceHasProviderCredit: vi.fn(),
}));
vi.mock("@/lib/vendors/openrouter", () => ({ createOpenRouterChatCompletion: vi.fn() }));

import { generatePersonProfileOnTranscript, generatePersonTimelineOnMeeting, queuePersonProfilesOnTranscript } from "@/inngest/person-profile";
import { createOpenRouterChatCompletion } from "@/lib/vendors/openrouter";
import { getPersonTimeline, refreshPersonTimeline } from "@/lib/person-timeline-store";
import { getStoredPersonProfile } from "@/lib/person-profile";
import { createPersonNote, deletePersonNote, listIntelPersonNotes, listPersonNotes, updatePersonNote } from "@/lib/person-notes";

// Opt in with a migrated, disposable localhost database. Fixtures roll back.
const url = process.env.PERSON_TEST_DATABASE_URL;
const team = randomUUID(), otherTeam = randomUUID(), owner = randomUUID(), member = randomUUID(), outsider = randomUUID(), guest = randomUUID();
let db: Client;

async function as<T>(user: string, run: () => Promise<T>) {
  await db.query("SAVEPOINT as_user");
  try {
    await db.query("select set_config('request.jwt.claims',$1,true)", [JSON.stringify({ sub: user })]);
    await db.query("SET LOCAL ROLE tape_authenticated");
    const result = await run();
    await db.query("RESET ROLE");
    await db.query("RELEASE SAVEPOINT as_user");
    return result;
  } catch (error) {
    await db.query("ROLLBACK TO SAVEPOINT as_user");
    await db.query("RESET ROLE");
    throw error;
  }
}
async function meetingWith(labels: Array<string | null>, timeline: Array<{ name: string; email: string }> = []) {
  const meeting = randomUUID(), job = randomUUID();
  await db.query("insert into meetings(id,team_id,owner_user_id,title,platform) values($1,$2,$3,'Call','upload')", [meeting, team, owner]);
  await db.query("insert into transcript_jobs(id,meeting_id,status) values($1,$2,'completed')", [job, meeting]);
  for (const [index, person] of timeline.entries()) {
    await db.query("insert into meeting_participant_timeline(meeting_id,recall_participant_id,name,email,start_ms) values($1,$2,$3,$4,0)", [meeting, String(index), person.name, person.email]);
  }
  const segments = [];
  for (const [index, label] of labels.entries()) {
    segments.push((await db.query("insert into transcript_segments(meeting_id,job_id,speaker,start_ms,text) values($1,$2,$3,$4,'Hello') returning id, meeting_speaker_id", [meeting, job, label, index * 1000])).rows[0]);
  }
  return { meeting, job, segments: segments as Array<{ id: string; meeting_speaker_id: string }> };
}
async function personOf(group: string) {
  return (await db.query("select person_id from meeting_speakers where id=$1", [group])).rows[0].person_id as string | null;
}
async function newPerson(name: string, emails: string[] = [], teamId = team) {
  const id = (await db.query("insert into workspace_people(team_id,preferred_name) values($1,$2) returning id", [teamId, name])).rows[0].id as string;
  for (const email of emails) await db.query("insert into person_emails(person_id,team_id,email) values($1,$2,$3)", [id, teamId, email]);
  return id;
}

describe.skipIf(!url)("person pages PostgreSQL", () => {
  beforeAll(async () => {
    if (!["localhost", "127.0.0.1"].includes(new URL(url!).hostname)) throw new Error("Local disposable database only");
    db = new Client({ connectionString: url });
    await db.connect();
    await db.query("BEGIN");
    await db.query("insert into teams(id,name) values($1,'Team'),($2,'Other')", [team, otherTeam]);
    for (const [id, email] of [[owner, "owner@team.test"], [member, "member@team.test"], [outsider, "outsider@other.test"], [guest, "guest@else.test"]]) {
      await db.query("insert into users(id,auth_user_id,email) values($1::uuid,$1::text,$2)", [id, email]);
    }
    await db.query("insert into team_memberships(team_id,user_id,role) values($1,$2,'owner'),($1,$3,'member'),($4,$5,'member'),($1,$6,'external')", [team, owner, member, otherTeam, outsider, guest]);
  });
  afterAll(async () => { if (db) { await db.query("ROLLBACK"); await db.end(); } });

  it("updates only changed timeline evidence and observes meeting access and corrected speaker labels", async () => {
    const person = await newPerson("Timeline Attendee");
    const first = await meetingWith(["Timeline Attendee"]);
    const later = await meetingWith(["Timeline Attendee", "Different Speaker"]);
    await db.query("update meeting_speakers set person_id=$1 where id=any($2::uuid[])", [person, [first.segments[0].meeting_speaker_id, later.segments[0].meeting_speaker_id]]);
    await db.query("update meetings set started_at='2026-03-01' where id=$1", [first.meeting]);
    await db.query("update meetings set started_at='2026-04-01' where id=$1", [later.meeting]);
    await db.query("update transcript_segments set text=$2 where id=$1", [first.segments[0].id, "I am building Harbor"]);
    await db.query("update transcript_segments set text=$2 where id=$1", [later.segments[0].id, "Harbor has a private beta"]);
    await db.query("insert into meeting_access(meeting_id,user_id,role,source) values($1,$2,'shared','manual')", [first.meeting, member]);
    const workspace = (userId: string) => ({ teamId: team, userId, domain: "team.test" });
    const provider = vi.mocked(createOpenRouterChatCompletion);
    provider.mockClear().mockImplementation(async input => {
      const [meeting] = JSON.parse(String(input.messages[1].content));
      const [segment] = meeting.segments;
      return JSON.stringify({ meetings: [{ id: meeting.id, observations: [{
        category: "project", topic: "Harbor", title: "Harbor", fact: segment.text,
        summary: segment.text, state: "active", segmentIds: [segment.id],
      }] }] });
    });

    expect(await as(owner, () => refreshPersonTimeline(workspace(owner), person, first.meeting))).toEqual({ remaining: 0 });
    expect(await as(owner, () => refreshPersonTimeline(workspace(owner), person, later.meeting))).toEqual({ remaining: 0 });
    expect(await as(owner, () => refreshPersonTimeline(workspace(owner), person))).toEqual({ remaining: 0 });
    expect(provider).toHaveBeenCalledTimes(2);
    expect((await as(owner, () => getPersonTimeline(workspace(owner), person)))[0].current.summary).toBe("Harbor has a private beta");
    expect((await as(member, () => getPersonTimeline(workspace(member), person)))[0].current.summary).toBe("I am building Harbor");
    expect(await as(guest, () => getPersonTimeline(workspace(guest), person))).toEqual([]);
    expect((await as(member, () => db.query("select * from person_timeline_evidence where person_id=$1", [person]))).rows).toHaveLength(1);

    await db.query("update meeting_speakers set person_id=null where id=$1", [later.segments[0].meeting_speaker_id]);
    expect((await as(owner, () => getPersonTimeline(workspace(owner), person)))[0].current.summary).toBe("I am building Harbor");
    await db.query("update transcript_segments set text=$2 where id=$1", [first.segments[0].id, "Harbor has launched"]);
    expect(await as(owner, () => getPersonTimeline(workspace(owner), person))).toEqual([]);
    await as(owner, () => refreshPersonTimeline(workspace(owner), person));
    expect(provider).toHaveBeenCalledTimes(3);
    expect((await as(owner, () => getPersonTimeline(workspace(owner), person)))[0].current.summary).toBe("Harbor has launched");
    provider.mockReset();
  });

  it("automatically records project evidence without personal inference for a six speaker meeting", async () => {
    const person = await newPerson("Large Meeting Attendee");
    const { meeting, segments } = await meetingWith(["Large Meeting Attendee", "Speaker 2", "Speaker 3", "Speaker 4", "Speaker 5", "Speaker 6"]);
    await db.query("update meeting_speakers set person_id=$1 where id=$2", [person, segments[0].meeting_speaker_id]);
    const provider = vi.mocked(createOpenRouterChatCompletion);
    provider.mockClear().mockImplementation(async input => {
      const [source] = JSON.parse(String(input.messages[1].content));
      expect(source.includePersonal).toBe(false);
      expect(source.segments.map((segment: { id: string }) => segment.id)).toEqual([segments[0].id]);
      const observation = { topic: "Harbor", title: "Harbor", fact: "beta", summary: "Building Harbor.", state: "active", segmentIds: [segments[0].id] };
      return JSON.stringify({ meetings: [{ id: meeting, observations: [
        { ...observation, category: "project" }, { ...observation, category: "preference" }, { ...observation, category: "trust" },
      ] }] });
    });
    const step = { run: async (_id: string, task: () => Promise<unknown>) => task() };
    const worker = generatePersonTimelineOnMeeting as unknown as {
      fn: (input: { event: { data: { meetingId: string; personId: string } }; step: typeof step }) => Promise<unknown>;
    };
    const runWorker = () => as(owner, () => worker.fn({
      event: { data: { meetingId: meeting, personId: person } }, step,
    }));
    expect(await runWorker()).toEqual({ remaining: 0 });
    expect(await runWorker()).toEqual({ remaining: 0 });
    expect(provider).toHaveBeenCalledTimes(1);
    const topics = await as(owner, () => getPersonTimeline({ teamId: team, userId: owner, domain: "team.test" }, person));
    expect(topics).toMatchObject([{
      category: "project",
      current: { meetingId: meeting, segmentId: segments[0].id },
    }]);
    provider.mockReset();
  });

  it("shares notes with Person page readers, limits editing to the author, and follows merges", async () => {
    const lucky = await newPerson("Lucky");
    const canonical = await newPerson("Lucky Verified");
    const ownWorkspace = { teamId: team, userId: owner, domain: "team.test" };
    const peerWorkspace = { ...ownWorkspace, userId: member };
    const note = await as(owner, () => createPersonNote(ownWorkspace, lucky, "Interested in models that run on a phone."));
    expect(note).toMatchObject({ body: "Interested in models that run on a phone.", canEdit: true });
    const noteId = note!.id;

    expect(await as(member, () => listPersonNotes(peerWorkspace, lucky))).toMatchObject([{ id: noteId, canEdit: false }]);
    expect(await as(guest, () => listPersonNotes({ ...ownWorkspace, userId: guest }, lucky))).toEqual([]);
    expect(await as(outsider, () => listIntelPersonNotes({ ...ownWorkspace, userId: outsider }))).toEqual([]);
    expect(await as(member, () => updatePersonNote(peerWorkspace, lucky, noteId, "Someone else's edit"))).toBeNull();
    expect(await as(member, () => deletePersonNote(peerWorkspace, lucky, noteId))).toBe(false);

    await db.query("update workspace_people set merged_into_id=$2 where id=$1", [lucky, canonical]);
    expect(await as(owner, () => updatePersonNote(ownWorkspace, canonical, noteId, "Interested in on-device mobile AI.")))
      .toMatchObject({ id: noteId, body: "Interested in on-device mobile AI." });
    expect(await as(member, () => listIntelPersonNotes(peerWorkspace))).toContainEqual(expect.objectContaining({
      id: noteId, personId: canonical, personName: "Lucky Verified", body: "Interested in on-device mobile AI.",
    }));
    expect(await as(owner, () => deletePersonNote(ownWorkspace, canonical, noteId))).toBe(true);
    expect(await as(member, () => listPersonNotes(peerWorkspace, canonical))).toEqual([]);
  });

  it("opens an unlinked speaker as a person without changing meeting attribution", async () => {
    const { meeting, segments } = await meetingWith(["Dana Wu", "Speaker 2"], [{ name: "Dana Wu", email: "dana@acme.test" }]);
    const personId = await as(owner, async () => (await db.query("select app_private.open_speaker_person($1,$2) id", [meeting, segments[0].meeting_speaker_id])).rows[0].id);
    expect(await personOf(segments[0].meeting_speaker_id)).toBe(personId);
    expect((await db.query("select email from person_emails where person_id=$1", [personId])).rows).toEqual([{ email: "dana@acme.test" }]);
    expect((await db.query("select attribution_revision from meetings where id=$1", [meeting])).rows[0].attribution_revision).toBe(0);
    // Opening again reuses the link; a generic label cannot become a person.
    expect(await as(owner, async () => (await db.query("select app_private.open_speaker_person($1,$2) id", [meeting, segments[0].meeting_speaker_id])).rows[0].id)).toBe(personId);
    await expect(as(owner, () => db.query("select app_private.open_speaker_person($1,$2)", [meeting, segments[1].meeting_speaker_id]))).rejects.toThrow(/name this speaker/i);
  });

  it("reuses the person with that confirmed email or unique full name instead of duplicating", async () => {
    const existing = await newPerson("Erin Park", ["erin@acme.test"]);
    const byEmail = await meetingWith(["erin@acme.test"]);
    // Auto attribution already links an email label.
    expect(await personOf(byEmail.segments[0].meeting_speaker_id)).toBe(existing);
    await db.query("update meeting_speakers set person_id=null where id=$1", [byEmail.segments[0].meeting_speaker_id]);
    const byName = await meetingWith(["Erin Park"]);
    const opened = await as(owner, async () => (await db.query("select app_private.open_speaker_person($1,$2) id", [byName.meeting, byName.segments[0].meeting_speaker_id])).rows[0].id);
    expect(opened).toBe(existing);
  });

  it("requires speaker edit rights to create people", async () => {
    const { meeting, segments } = await meetingWith(["Finn Lo"]);
    await expect(as(member, () => db.query("select app_private.open_speaker_person($1,$2)", [meeting, segments[0].meeting_speaker_id]))).rejects.toThrow(/not found/i);
    await expect(as(outsider, () => db.query("select app_private.open_participant_person($1,'finn@acme.test')", [meeting]))).rejects.toThrow(/not found/i);
  });

  it("opens a participant by email only when they took part", async () => {
    const { meeting } = await meetingWith(["Gia"], [{ name: "Gia Romano", email: "Gia@Acme.test" }]);
    const id = await as(owner, async () => (await db.query("select app_private.open_participant_person($1,'gia@acme.test','Gia Romano') id", [meeting])).rows[0].id);
    expect((await db.query("select preferred_name from workspace_people where id=$1", [id])).rows[0].preferred_name).toBe("Gia Romano");
    await expect(as(owner, () => db.query("select app_private.open_participant_person($1,'stranger@acme.test')", [meeting]))).rejects.toThrow(/participant/i);
  });

  it("merges duplicates, redirects, and attributes future meetings by every remembered name and email", async () => {
    const keep = await newPerson("Hana Sato", ["hana@acme.test"]);
    const duplicate = await newPerson("hana.s", ["hana.sato@gmail.test"]);
    const old = await meetingWith(["hana.s"]);
    await db.query("update meeting_speakers set person_id=$1 where id=$2", [duplicate, old.segments[0].meeting_speaker_id]);
    await db.query("insert into person_profiles(person_id,generated_by,team_id,profile) values($1,$2,$3,'{}')", [keep, owner, team]);

    // Only someone who can edit every affected meeting, or an admin, may merge.
    await expect(as(member, () => db.query("select app_private.merge_people($1,array[$2]::uuid[])", [keep, duplicate]))).rejects.toThrow(/admin/i);
    await expect(as(guest, () => db.query("select app_private.merge_people($1,array[$2]::uuid[])", [keep, duplicate]))).rejects.toThrow(/not found/i);
    await as(owner, () => db.query("select app_private.merge_people($1,array[$2]::uuid[],'Hana Sato')", [keep, duplicate]));
    expect((await db.query("select count(*)::int n from meeting_speaker_changes where metadata->>'action'='merge_people' and metadata->>'personId'=$1", [keep])).rows[0].n).toBe(1);

    expect(await personOf(old.segments[0].meeting_speaker_id)).toBe(keep);
    expect((await db.query("select merged_into_id from workspace_people where id=$1", [duplicate])).rows[0].merged_into_id).toBe(keep);
    expect((await db.query("select email from person_emails where person_id=$1 order by email", [keep])).rows.map(row => row.email).sort()).toEqual(["hana.sato@gmail.test", "hana@acme.test"]);
    expect((await db.query("select attribution_revision from meetings where id=$1", [old.meeting])).rows[0].attribution_revision).toBe(0);
    expect((await db.query("select count(*)::int n from person_profiles where person_id=$1", [keep])).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int n from person_merges where target_person_id=$1", [keep])).rows[0].n).toBe(1);

    const future = await meetingWith(["Hana.S", "hana.sato@gmail.test", "hana sato", "Speaker 1"]);
    const people = await Promise.all(future.segments.map(segment => personOf(segment.meeting_speaker_id)));
    expect(people).toEqual([keep, keep, keep, null]);
  });

  it("merges an existing speaker into the invitation email owner and preserves links", async () => {
    const email = "jo@example.test";
    const canonical = await newPerson("Jo Lee", [email]);
    const duplicate = await newPerson("Jo", ["other@example.test"]);
    const foreign = await newPerson("Another Jo", [email], otherTeam);
    const call = await meetingWith(["Jo"], [{ name: "Jo", email }]);
    const line = call.segments[0];
    await db.query("update meeting_speakers set person_id=$1 where id=$2", [duplicate, line.meeting_speaker_id]);
    const edit = { segmentId: line.id, expectedRevision: 0, speaker: "Jo", linkAction: "link",
      personId: duplicate, participantEmail: email.toUpperCase() };
    const result = await as(owner, async () => (await db.query("select app_private.mutate_speaker($1,$2) r", [call.meeting, edit])).rows[0].r);
    expect(result.person.id).toBe(canonical);
    expect(result.person.emails).toEqual([email, "other@example.test"]);
    expect(await personOf(line.meeting_speaker_id)).toBe(canonical);
    expect((await db.query("select merged_into_id from workspace_people where id=$1", [duplicate])).rows[0].merged_into_id).toBe(canonical);
    expect((await db.query("select merged_into_id from workspace_people where id=$1", [foreign])).rows[0].merged_into_id).toBeNull();
  });

  it("undoes the latest merge exactly", async () => {
    const keep = await newPerson("Lena Ortiz", ["lena@acme.test"]);
    const first = await newPerson("L. Ortiz", ["lortiz@gmail.test"]);
    const second = await newPerson("lena");
    const meeting = await meetingWith(["L. Ortiz"]);
    await db.query("update meeting_speakers set person_id=$1 where id=$2", [first, meeting.segments[0].meeting_speaker_id]);
    await as(owner, () => db.query("select app_private.merge_people($1,array[$2,$3]::uuid[],'L. Ortiz')", [keep, first, second]));
    const restored = await as(owner, async () => (await db.query("select app_private.unmerge_people($1) r", [keep])).rows[0].r);
    expect([...restored.restored].sort()).toEqual([first, second].sort());
    expect(await personOf(meeting.segments[0].meeting_speaker_id)).toBe(first);
    expect((await db.query("select preferred_name from workspace_people where id=$1", [keep])).rows[0].preferred_name).toBe("Lena Ortiz");
    expect((await db.query("select email from person_emails where person_id=$1 order by email", [keep])).rows.map(row => row.email)).toEqual(["lena@acme.test"]);
    expect((await db.query("select email from person_emails where person_id=$1 order by email", [first])).rows.map(row => row.email)).toEqual(["lortiz@gmail.test"]);
    expect((await db.query("select count(*)::int n from person_names where person_id=$1", [keep])).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int n from workspace_people where id in ($1,$2) and merged_into_id is not null", [first, second])).rows[0].n).toBe(0);
    await expect(as(owner, () => db.query("select app_private.unmerge_people($1)", [keep]))).rejects.toThrow(/nothing to undo/i);
  });

  it("never attributes an ambiguous name, a lone first name, or across workspaces", async () => {
    const a = await newPerson("Ivy Chen"), b = await newPerson("Ivy Chen 2"), foreign = await newPerson("Jo Bell", [], otherTeam);
    await db.query("select app_private.remember_person_name($1,$2,'Ivy Chen'),app_private.remember_person_name($3,$2,'Ivy Chen'),app_private.remember_person_name($1,$2,'Ivy')", [a, team, b]);
    await db.query("select app_private.remember_person_name($1,$2,'Jo Bell')", [foreign, otherTeam]);
    expect((await db.query("select count(*)::int n from person_names where name_key='ivy'")).rows[0].n).toBe(0);
    const meeting = await meetingWith(["Ivy Chen", "Jo Bell", "Ivy"]);
    expect(await personOf(meeting.segments[0].meeting_speaker_id)).toBeNull();
    expect(await personOf(meeting.segments[1].meeting_speaker_id)).toBeNull();
    expect(await personOf(meeting.segments[2].meeting_speaker_id)).toBeNull();
    await expect(as(owner, () => db.query("select app_private.merge_people($1,array[$2]::uuid[])", [a, foreign]))).rejects.toThrow(/workspace/i);
    await expect(as(outsider, () => db.query("select app_private.merge_people($1,array[$2]::uuid[])", [a, b]))).rejects.toThrow(/not found/i);
  });

  it("shows colleagues every team meeting with the person, without opening transcripts", async () => {
    const person = await newPerson("Noor Haddad", ["noor@acme.test"]);
    const spoke = await meetingWith(["Noor Haddad", "Owner"]);
    await db.query("update meeting_speakers set person_id=$1 where id=$2", [person, spoke.segments[0].meeting_speaker_id]);
    const invited = await meetingWith([]);
    await db.query("insert into meeting_attendees(meeting_id,email) values($1,'noor@acme.test'),($1,'member@team.test')", [invited.meeting]);
    const list = await as(member, async () => (await db.query("select * from app_private.person_team_meetings($1)", [person])).rows);
    expect(list.map(row => [row.id, row.canOpen, Number(row.talkMs ?? 0) > 0]).sort()).toEqual([[spoke.meeting, false, true], [invited.meeting, false, false]].sort());
    expect(list.find(row => row.id === invited.meeting).colleagues.sort()).toEqual(["member@team.test", "owner@team.test"]);
    const direct = await as(member, () => db.query("select text from transcript_segments where meeting_id=$1", [spoke.meeting]));
    expect(direct.rows).toHaveLength(0);
    for (const onlySubject of [true, false]) {
      await expect(as(member, () => db.query("select * from app_private.person_team_segments($1,$2::uuid[],$3)",
        [person, [spoke.meeting], onlySubject]))).rejects.toMatchObject({ code: "42501" });
    }
    const refs = () => db.query("select * from app_private.person_segment_references($1,$2::uuid[])", [person, [spoke.meeting]]);
    expect((await as(member, refs)).rows).toEqual([
      { id: spoke.segments[0].id, meetingId: spoke.meeting, names: expect.arrayContaining(["Noor Haddad"]) },
    ]);
    for (const account of [guest, outsider]) {
      await expect(as(account, refs)).rejects.toMatchObject({ code: "42501" });
      await expect(as(account, () => db.query("select * from app_private.person_team_meetings($1)", [person]))).rejects.toThrow(/not found/i);
    }
    const access = await db.query(`select has_function_privilege('tape_mcp',
      'app_private.person_team_segments(uuid,uuid[],boolean)', 'execute') as raw`);
    expect(access.rows[0].raw).toBe(false);
    expect(await as(member, async () => (await db.query("select app_private.is_person_colleague($1) c", [person])).rows[0].c)).toBe(false);
  });

  it("generates and refreshes a linked external speaker from transcript completion without a page visit", async () => {
    const person = await newPerson("Tara Shah", ["tara@acme.test"]);
    await newPerson("Team Member", ["member@team.test"]);
    const { meeting, job, segments } = await meetingWith(["tara@acme.test", "member@team.test", "Speaker 3"]);
    const input = { meetingId: meeting, transcriptJobId: job };
    const generation = vi.mocked(createOpenRouterChatCompletion);
    const skill = { level: "unclear", summary: "Not enough evidence.", sources: [] };
    generation.mockResolvedValue(JSON.stringify({
      headline: null, background: [], role: [], achievements: [],
      expertise: { technical: skill, operational: skill, business: skill, social: skill },
      recentFocus: [{ text: "She greeted the team.", sources: [segments[0].id] }],
    }));
    const run = async (_name: string, work: () => unknown) => work();
    const sendEvent = vi.fn();
    const queue = (data: unknown) => (queuePersonProfilesOnTranscript as unknown as {
      fn: (input: unknown) => Promise<unknown>;
    }).fn({ event: { data }, step: { run, sendEvent } });
    const generate = (data: unknown) => (generatePersonProfileOnTranscript as unknown as {
      fn: (input: unknown) => Promise<unknown>;
    }).fn({ event: { data }, step: { run } });

    expect(await as(owner, () => queue(input))).toEqual({ queued: 0 });
    expect(sendEvent).not.toHaveBeenCalled();
    expect(await as(owner, () => queue({ ...input, sendCompletionEmail: true }))).toEqual({ queued: 1 });
    expect(sendEvent).toHaveBeenCalledWith("queue-person-profiles", [{
      id: `person-profile:${job}:${person}`, name: "person/profile.generate", data: { ...input, personId: person },
    }]);
    expect(await as(owner, () => generate({ ...input, personId: person }))).toEqual({ status: "ready" });
    const profile = await as(member, () => getStoredPersonProfile({ teamId: team, userId: member, domain: "team.test" }, person));
    expect(profile?.profile.recentFocus[0].sources).toEqual([segments[0].id]);
    expect(profile?.sourceMeetings.map(item => item.id)).toEqual([meeting]);
    expect(await as(owner, () => generate({ ...input, personId: person }))).toEqual({ status: "ready" });
    expect(generation).toHaveBeenCalledTimes(1);

    const next = await meetingWith(["tara@acme.test"]);
    const nextInput = { meetingId: next.meeting, transcriptJobId: next.job, personId: person };
    expect(await as(owner, () => generate(nextInput))).toEqual({ status: "ready" });
    expect(generation).toHaveBeenCalledTimes(2);
    const updated = await as(member, () => getStoredPersonProfile({ teamId: team, userId: member, domain: "team.test" }, person));
    expect(updated?.sourceMeetings.map(item => item.id)).toContain(next.meeting);

    await db.query("insert into transcript_jobs(meeting_id,status,created_at) values($1,'queued',now() + interval '1 minute')", [next.meeting]);
    expect(await as(owner, () => generate(nextInput))).toEqual({ status: "skipped" });
    expect(generation).toHaveBeenCalledTimes(2);
  });

  it("shares a person's profile and to do progress with colleagues only", async () => {
    const person = await newPerson("Kai Moss");
    await as(owner, () => db.query("insert into person_profiles(person_id,generated_by,team_id,profile) values($1,$2,$3,'{\"summary\":\"team view\"}')", [person, owner, team]));
    expect(await as(member, async () => (await db.query("select * from person_profiles where person_id=$1", [person])).rows)).toHaveLength(1);
    expect(await as(guest, async () => (await db.query("select * from person_profiles where person_id=$1", [person])).rows)).toHaveLength(0);
    await expect(as(member, () => db.query("insert into person_profiles(person_id,generated_by,team_id,profile) values($1,$2,$3,'{}') on conflict (person_id) do update set generated_by=excluded.generated_by", [person, owner, team]))).rejects.toThrow(/row-level security/i);
    expect(await as(outsider, async () => (await db.query("select * from workspace_people where id=$1", [person])).rows)).toHaveLength(0);
    expect(await as(guest, async () => (await db.query("select app_private.is_internal_member($1) ok", [team])).rows[0].ok)).toBe(false);
    await expect(as(member, () => db.query("insert into person_names(person_id,team_id,name_key,name) values($1,$2,'x','x')", [person, team]))).rejects.toThrow(/permission denied/i);

    // A colleague who cannot open the meeting still moves its to do along.
    const { meeting } = await meetingWith(["Kai Moss"]);
    const key = "a".repeat(32);
    const progress = await as(member, async () => (await db.query("select app_private.set_todo_status($1,$2,'cancelled') s", [meeting, key])).rows[0].s);
    expect(progress).toMatchObject({ status: "cancelled", updatedBy: "member@team.test" });
    const done = await as(owner, async () => (await db.query("select app_private.set_todo_status($1,$2,'done') s", [meeting, key])).rows[0].s);
    expect(done).toMatchObject({ status: "done", updatedBy: "owner@team.test" });
    expect(await as(member, async () => (await db.query("select status from followup_todo_states where meeting_id=$1", [meeting])).rows)).toEqual([{ status: "done" }]);
    await expect(as(guest, () => db.query("select app_private.set_todo_status($1,$2,'todo')", [meeting, key]))).rejects.toThrow(/not found/i);
    await expect(as(outsider, () => db.query("select app_private.set_todo_status($1,$2,'todo')", [meeting, key]))).rejects.toThrow(/not found/i);
    await expect(as(member, () => db.query("select app_private.set_todo_status($1,$2,'archived')", [meeting, key]))).rejects.toThrow(/valid status/i);
    await expect(as(member, () => db.query("update followup_todo_states set status='todo'"))).rejects.toThrow(/permission denied/i);
  });
});

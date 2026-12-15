import { describe, expect, it } from "vitest";

import {
  getMeetingShareMatchKeys,
  hasReliableMeetingShareMatchKeys,
  meetingsShareReliableMatch,
} from "@/lib/meeting-share-matching";

describe("meeting sharing", () => {
  it("matches related meetings by exact participant or title and company", () => {
    const currentKeys = getMeetingShareMatchKeys({
      attendeeEmails: ["alice@nascent.xyz", "owner@iosg.vc"],
      title: "IOSG <> Nascent",
      workspaceDomain: "iosg.vc",
    });

    expect(currentKeys).toEqual([
      "title:iosg <> nascent",
      "participant:email:alice@nascent.xyz",
      "participant:domain:nascent.xyz",
    ]);
    expect(
      meetingsShareReliableMatch(
        currentKeys,
        getMeetingShareMatchKeys({
          attendeeEmails: ["alice@nascent.xyz"],
          title: "Quarterly update",
          workspaceDomain: "iosg.vc",
        }),
      ),
    ).toBe(true);
    expect(
      meetingsShareReliableMatch(
        currentKeys,
        getMeetingShareMatchKeys({
          attendeeEmails: ["bob@example.com"],
          title: "Unrelated call",
          workspaceDomain: "iosg.vc",
        }),
      ),
    ).toBe(false);

    expect(
      meetingsShareReliableMatch(
        getMeetingShareMatchKeys({
          attendeeEmails: ["alice@nascent.xyz"],
          title: "Quarterly update",
          workspaceDomain: "iosg.vc",
        }),
        getMeetingShareMatchKeys({
          attendeeEmails: ["bob@nascent.xyz"],
          title: "Quarterly update",
          workspaceDomain: "iosg.vc",
        }),
      ),
    ).toBe(true);
    expect(
      meetingsShareReliableMatch(
        getMeetingShareMatchKeys({
          attendeeEmails: ["alice@nascent.xyz"],
          title: "Quarterly update",
          workspaceDomain: "iosg.vc",
        }),
        getMeetingShareMatchKeys({
          attendeeEmails: ["bob@other.xyz"],
          title: "Quarterly update",
          workspaceDomain: "iosg.vc",
        }),
      ),
    ).toBe(false);
    expect(
      meetingsShareReliableMatch(
        getMeetingShareMatchKeys({
          attendeeEmails: ["alice@nascent.xyz"],
          title: "Quarterly update",
          workspaceDomain: "iosg.vc",
        }),
        getMeetingShareMatchKeys({
          attendeeEmails: ["bob@nascent.xyz"],
          title: "Product demo",
          workspaceDomain: "iosg.vc",
        }),
      ),
    ).toBe(false);
  });

  it("requires an exact participant or a title and company pair", () => {
    expect(
      hasReliableMeetingShareMatchKeys(["participant:email:a@vendor.com"]),
    ).toBe(true);
    expect(
      hasReliableMeetingShareMatchKeys([
        "title:weekly sync",
        "participant:domain:vendor.com",
      ]),
    ).toBe(true);
    expect(hasReliableMeetingShareMatchKeys(["title:weekly sync"])).toBe(
      false,
    );
    expect(
      hasReliableMeetingShareMatchKeys(["participant:domain:vendor.com"]),
    ).toBe(false);
  });

  it("matches internal occurrences only within the same calendar series", () => {
    const occurrence = (connectionId: string, externalEventId: string) =>
      getMeetingShareMatchKeys({
        attendeeEmails: ["owner@iosg.vc"],
        title: "Investment strategy",
        workspaceDomain: "iosg.vc",
        connectionId,
        externalEventId,
      });
    const seed = occurrence("calendar1", "abc123_20261124T020000Z");
    expect(hasReliableMeetingShareMatchKeys(seed)).toBe(true);
    expect(meetingsShareReliableMatch(seed, occurrence("calendar1", "abc123_20261208T020000Z"))).toBe(true);
    expect(meetingsShareReliableMatch(seed, occurrence("calendar2", "abc123_20261208T020000Z"))).toBe(false);
    expect(meetingsShareReliableMatch(seed, occurrence("calendar1", "def456_20261208T020000Z"))).toBe(false);
    expect(hasReliableMeetingShareMatchKeys(occurrence("calendar1", "abc123"))).toBe(false);
  });

  it("keeps external guests who use the owner's personal email provider", () => {
    expect(
      getMeetingShareMatchKeys({
        attendeeEmails: ["OWNER@gmail.com", "guest@gmail.com"],
        ownerEmails: ["owner@gmail.com"],
        title: "Google Meet",
        workspaceDomain: "iosg.vc",
      }),
    ).toEqual(["participant:email:guest@gmail.com"]);
  });

  it("does not create broad title rules for generic meeting names", () => {
    expect(
      getMeetingShareMatchKeys({
        attendeeEmails: [],
        title: "Google Meet",
        workspaceDomain: "iosg.vc",
      }),
    ).toEqual([]);
  });
});

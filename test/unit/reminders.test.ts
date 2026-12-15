import { describe, expect, it } from "vitest";
import type { ReminderPlanDraft } from "../../src/server/models";
import { buildPlanInput, validatePlan } from "../../src/server/reminders";
import { calendar, describeNow, parseDate, parseTime, zonedToUtc } from "../../src/server/time";

const TZ = "America/Los_Angeles";
// Mon 2026-12-14 21:30 in Los Angeles (UTC-8).
const NOW = Date.UTC(2026, 11, 15, 5, 30);
const at = (iso: string) => Date.parse(iso);

const draft = (over: Partial<ReminderPlanDraft>): ReminderPlanDraft => ({
  title: "Gift for Sam",
  eventDate: null,
  eventTime: null,
  eventDescription: null,
  alerts: [],
  question: null,
  reason: "r",
  ...over,
});
const alert = (date: string, time: string | null = null, urgency: "gentle" | "normal" | "urgent" = "normal", message = `m ${date} ${time}`) => ({
  date,
  time,
  message,
  urgency,
});

describe("time helpers", () => {
  it("converts local wall time to UTC across DST", () => {
    expect(zonedToUtc({ year: 2026, month: 11, day: 20, hour: 9, minute: 0 }, "America/Chicago")).toBe(at("2026-11-20T15:00:00Z"));
    expect(zonedToUtc({ year: 2027, month: 7, day: 1, hour: 9, minute: 0 }, "America/Chicago")).toBe(at("2027-07-01T14:00:00Z"));
    // 02:30 doesn't exist on the spring-forward day: lands just after the gap.
    expect(zonedToUtc({ year: 2027, month: 3, day: 14, hour: 2, minute: 30 }, "America/New_York")).toBe(at("2027-03-14T07:30:00Z"));
    // 01:30 happens twice on the fall-back day: the first one.
    expect(zonedToUtc({ year: 2027, month: 11, day: 7, hour: 1, minute: 30 }, "America/New_York")).toBe(at("2027-11-07T05:30:00Z"));
    expect(zonedToUtc({ year: 2026, month: 12, day: 15, hour: 9, minute: 0 }, "Asia/Kolkata")).toBe(at("2026-12-15T03:30:00Z"));
  });

  it("describes today and the coming days in the person's zone, across the year end", () => {
    expect(describeNow(NOW, TZ)).toBe("Mon 2026-12-14 21:30");
    // Already Tuesday in UTC, still Monday in Los Angeles.
    const days = calendar(NOW, TZ, 60);
    expect(days[0]).toBe("Mon 2026-12-14");
    expect(days[4]).toBe("Fri 2026-12-18");
    expect(days).toContain("Fri 2027-01-01");
    expect(buildPlanInput("x", "", TZ, NOW)).toMatchObject({ now: "Mon 2026-12-14 21:30", timeZone: TZ });
  });

  it("parses only real dates and times", () => {
    expect(parseDate("2027-02-29")).toBeNull();
    expect(parseDate("2028-02-29")).toEqual({ year: 2028, month: 2, day: 29 });
    expect(parseDate("Friday")).toBeNull();
    expect(parseTime("9:05")).toEqual({ hour: 9, minute: 5 });
    expect(parseTime("24:00")).toBeNull();
    expect(parseTime(null)).toBeNull();
  });
});

describe("validatePlan", () => {
  it("converts a shipping plan to UTC, untimed alerts at 09:00 local", () => {
    const plan = validatePlan(
      draft({
        eventDate: "2027-11-20",
        eventDescription: "Sam's birthday",
        alerts: [alert("2027-11-06", null, "gentle"), alert("2027-11-13", "18:00", "urgent")],
      }),
      "gift",
      TZ,
      NOW,
    );
    expect(plan).toMatchObject({ title: "Gift for Sam", eventAllDay: true, eventNote: "Sam's birthday", question: null });
    expect(plan.eventAt).toBe(at("2027-11-20T08:00:00Z"));
    expect(plan.alerts.map((a) => [a.fireAt, a.urgency])).toEqual([
      [at("2027-11-06T16:00:00Z"), "gentle"], // 09:00 PDT
      [at("2027-11-14T02:00:00Z"), "urgent"], // 18:00 PST
    ]);
  });

  it("drops invalid, past and far-off alerts, and sorts the rest", () => {
    const plan = validatePlan(
      draft({ alerts: [alert("2026-12-18", "08:00"), alert("nope"), alert("2026-12-10", "09:00"), alert("2029-01-01"), alert("2026-12-16", "25:00"), alert("2026-12-15", "07:00")] }),
      "x",
      TZ,
      NOW,
    );
    expect(plan.alerts.map((a) => a.fireAt)).toEqual([
      at("2026-12-15T15:00:00Z"),
      at("2026-12-16T17:00:00Z"), // an invalid time falls back to 09:00
      at("2026-12-18T16:00:00Z"),
    ]);
  });

  it("sends an untimed alert for today now instead of dropping it", () => {
    const plan = validatePlan(draft({ alerts: [alert("2026-12-14")] }), "buy milk today", TZ, NOW);
    expect(plan.alerts).toEqual([expect.objectContaining({ fireAt: NOW })]);
  });

  it("merges alerts that are close together, keeping the more urgent", () => {
    const plan = validatePlan(
      draft({ alerts: [alert("2026-12-18", "09:00", "urgent", "first"), alert("2026-12-18", "09:30", "normal", "second"), alert("2026-12-18", "12:00", "gentle", "third")] }),
      "x",
      TZ,
      NOW,
    );
    expect(plan.alerts.map((a) => a.message)).toEqual(["first", "third"]);
  });

  it("caps the number of alerts, keeping the first and the last few", () => {
    const alerts = Array.from({ length: 12 }, (_, i) => alert(`2027-01-${String(i + 1).padStart(2, "0")}`, "10:00", "normal", `a${i}`));
    const plan = validatePlan(draft({ alerts }), "x", TZ, NOW);
    expect(plan.alerts.map((a) => a.message)).toEqual(["a0", "a5", "a6", "a7", "a8", "a9", "a10", "a11"]);
  });

  it("prefers going live over asking, and asks only with nothing to schedule", () => {
    expect(validatePlan(draft({ alerts: [alert("2026-12-18")], question: "When?" }), "x", TZ, NOW)).toMatchObject({ question: null });
    expect(validatePlan(draft({ question: "  What time is the appointment? " }), "x", TZ, NOW)).toMatchObject({ alerts: [], question: "What time is the appointment?" });
  });

  it("asks again when the only date has already passed", () => {
    const plan = validatePlan(draft({ eventDate: "2026-11-30", alerts: [alert("2026-11-29")] }), "call mom 11/30", TZ, NOW);
    expect(plan.alerts).toEqual([]);
    expect(plan.question).toMatch(/Nov 30, 2026 has already passed/);
  });

  it("never drops a request: with nothing at all it reminds now", () => {
    const plan = validatePlan(draft({ title: "  " }), "water the plants\nsoon", TZ, NOW);
    expect(plan).toMatchObject({ title: "water the plants", alerts: [{ fireAt: NOW, message: "water the plants", urgency: "normal" }] });
  });
});

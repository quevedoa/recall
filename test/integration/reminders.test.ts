import { describe, expect, it, vi } from "vitest";
import { FakeModel, setup } from "../helpers";
import type { ReminderPlanInput } from "../../src/server/models";

const TZ = "America/Los_Angeles";

/** A date `days` from the first calendar day the planner was shown. */
const dayFrom = (input: ReminderPlanInput, days: number) => input.calendar[days]!.split(" ")[1]!;

function planner() {
  return new FakeModel().withPlan((input) => ({
    title: "Gift for Sam",
    eventDate: dayFrom(input, 20),
    eventTime: null,
    eventDescription: "Sam's birthday",
    alerts: [
      { date: dayFrom(input, 6), time: null, message: "Start looking for Sam's gift.", urgency: "gentle" },
      { date: dayFrom(input, 13), time: "18:00", message: "Order Sam's gift today.", urgency: "urgent" },
    ],
    question: null,
    reason: "Shipping needs about a week.",
  }));
}

describe("reminders", () => {
  it("captures, plans in the background, and goes live", async () => {
    const llm = planner();
    const { ctx, call } = setup(llm);
    const created = await call("POST", "/api/reminders", { text: "buy Sam a gift, needs shipping, birthday in 20 days", tz: TZ });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ status: "parsing", title: null, tz: TZ, alerts: [] });

    await ctx.loop.tick();
    expect(llm.planCalls[0]).toMatchObject({ text: "buy Sam a gift, needs shipping, birthday in 20 days", timeZone: TZ });
    expect(llm.planCalls[0]!.calendar).toHaveLength(60);

    const r = (await call("GET", `/api/reminders/${created.json.id}`)).json;
    expect(r).toMatchObject({ status: "active", title: "Gift for Sam", eventAllDay: true, eventNote: "Sam's birthday", reason: "Shipping needs about a week." });
    expect(r.alerts.map((a: any) => [a.urgency, a.status])).toEqual([
      ["gentle", "scheduled"],
      ["urgent", "scheduled"],
    ]);
    const upcoming = (await call("GET", "/api/reminders/upcoming")).json.alerts;
    expect(upcoming.map((a: any) => a.message)).toEqual(["Start looking for Sam's gift.", "Order Sam's gift today."]);
    expect(upcoming[0].title).toBe("Gift for Sam");

    await ctx.loop.tick();
    expect(llm.planCalls).toHaveLength(1);
  });

  it("validates input", async () => {
    const { call } = setup();
    expect((await call("POST", "/api/reminders", { text: "  " })).status).toBe(400);
    expect((await call("POST", "/api/reminders", { text: "x", tz: "Mars/Olympus" })).json.error).toBe("invalid_tz");
    expect((await call("GET", "/api/reminders/99")).status).toBe(404);
    expect((await call("PATCH", "/api/reminder-alerts/99", { status: "seen" })).status).toBe(404);
    // Without a model, reminders wait in planning, and can't take alerts yet.
    const r = (await call("POST", "/api/reminders", { text: "call mom" })).json;
    expect((await call("POST", `/api/reminders/${r.id}/alerts`, { fireAt: Date.now() + 1000 })).json.error).toBe("planning");
  });

  it("marks alerts due when their time comes, and handles them", async () => {
    const llm = new FakeModel().withPlan((input) => ({
      title: "Call mom",
      eventDate: null,
      eventTime: null,
      eventDescription: null,
      alerts: [{ date: dayFrom(input, 0), time: null, message: "Call mom.", urgency: "normal" }],
      question: null,
      reason: "",
    }));
    const { ctx, call } = setup(llm);
    const r = (await call("POST", "/api/reminders", { text: "call mom", tz: "Pacific/Kiritimati" })).json;
    await ctx.loop.tick();
    let alerts = (await call("GET", `/api/reminders/${r.id}`)).json.alerts;
    expect(alerts).toHaveLength(1);
    const id = alerts[0].id;

    // Push it into the past, as if its time had come.
    const later = await call("PATCH", `/api/reminder-alerts/${id}`, { fireAt: Date.now() - 1000 });
    expect(later.json.alerts[0].status).toBe("due");
    expect((await call("GET", "/api/reminders/upcoming")).json.alerts).toEqual([]);

    // Snooze: back to scheduled.
    const snoozed = await call("PATCH", `/api/reminder-alerts/${id}`, { fireAt: Date.now() + 3_600_000 });
    expect(snoozed.json.alerts[0].status).toBe("scheduled");
    ctx.db.prepare("UPDATE reminder_alerts SET fire_at = ? WHERE id = ?").run(Date.now() - 1, id);
    await ctx.loop.tick();
    alerts = (await call("GET", `/api/reminders/${r.id}`)).json.alerts;
    expect(alerts[0].status).toBe("due");

    expect((await call("PATCH", `/api/reminder-alerts/${id}`, { status: "seen" })).json.alerts[0].status).toBe("seen");
  });

  it("finishing a reminder dismisses its remaining alerts, and reopening keeps the plan", async () => {
    const llm = planner();
    const { ctx, call } = setup(llm);
    const r = (await call("POST", "/api/reminders", { text: "gift", tz: TZ })).json;
    await ctx.loop.tick();
    const done = (await call("PATCH", `/api/reminders/${r.id}`, { done: true })).json;
    expect(done.status).toBe("done");
    expect(done.doneAt).toBeTypeOf("number");
    expect(done.alerts.map((a: any) => a.status)).toEqual(["dismissed", "dismissed"]);
    expect((await call("GET", "/api/reminders/upcoming")).json.alerts).toEqual([]);
    ctx.db.prepare("UPDATE reminder_alerts SET fire_at = ?").run(Date.now() - 1);
    await ctx.loop.tick();
    expect((await call("GET", `/api/reminders/${r.id}`)).json.alerts.map((a: any) => a.status)).toEqual(["dismissed", "dismissed"]);

    const reopened = (await call("PATCH", `/api/reminders/${r.id}`, { done: false })).json;
    expect(reopened).toMatchObject({ status: "active", doneAt: null, title: "Gift for Sam" });
    expect((await call("GET", "/api/reminders")).json.reminders.map((x: any) => x.id)).toEqual([r.id]);
  });

  it("asks a question when it can't place anything, and plans again with the answer", async () => {
    const llm = new FakeModel().withPlan((input) =>
      input.answers
        ? {
            title: "Call mom",
            eventDate: dayFrom(input, 3),
            eventTime: "14:00",
            eventDescription: "Appointment",
            alerts: [{ date: dayFrom(input, 3), time: "15:00", message: "Call mom now.", urgency: "normal" }],
            question: null,
            reason: "",
          }
        : { title: "Call mom", eventDate: null, eventTime: null, eventDescription: null, alerts: [], question: "When is the appointment?", reason: "" },
    );
    const { ctx, call } = setup(llm);
    const r = (await call("POST", "/api/reminders", { text: "call mom after my appointment", tz: TZ })).json;
    expect((await call("PATCH", `/api/reminders/${r.id}`, { answer: "x" })).json.error).toBe("no_question");
    await ctx.loop.tick();
    expect((await call("GET", `/api/reminders/${r.id}`)).json).toMatchObject({ status: "needs_input", question: "When is the appointment?" });
    expect((await call("GET", "/api/reminders/upcoming")).json.alerts).toEqual([]);

    expect((await call("PATCH", `/api/reminders/${r.id}`, { answer: "Thursday at 2pm" })).json).toMatchObject({ status: "parsing", question: null });
    await ctx.loop.tick();
    expect(llm.planCalls[1]!.answers).toBe("Q: When is the appointment?\nA: Thursday at 2pm\n");
    const planned = (await call("GET", `/api/reminders/${r.id}`)).json;
    expect(planned).toMatchObject({ status: "active", eventAllDay: false });
    expect(planned.alerts.map((a: any) => a.message)).toEqual(["Call mom now."]);
  });

  it("adding an alert by hand answers a pending question", async () => {
    const llm = new FakeModel().withPlan(() => ({ title: "", eventDate: null, eventTime: null, eventDescription: null, alerts: [], question: "When?", reason: "" }));
    const { ctx, call } = setup(llm);
    const r = (await call("POST", "/api/reminders", { text: "renew passport", tz: TZ })).json;
    await ctx.loop.tick();
    const fireAt = Date.now() + 86_400_000;
    const res = await call("POST", `/api/reminders/${r.id}/alerts`, { fireAt });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ status: "active", question: null, alerts: [{ fireAt, message: "renew passport", status: "scheduled" }] });
    const removed = (await call("DELETE", `/api/reminder-alerts/${res.json.alerts[0].id}`)).json;
    expect(removed.alerts).toEqual([]);
  });

  it("re-plans from scratch when the text is edited, and drops a plan that went stale meanwhile", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const llm = new FakeModel().withPlan(async (input) => {
      if (input.text === "first") await gate;
      return { title: input.text, eventDate: null, eventTime: null, eventDescription: null, alerts: [{ date: dayFrom(input, 2), time: null, message: input.text, urgency: "normal" }], question: null, reason: "" };
    });
    const { ctx, call } = setup(llm);
    const r = (await call("POST", "/api/reminders", { text: "first", tz: TZ })).json;
    const ticking = ctx.loop.tick();
    await vi.waitFor(() => expect(llm.planCalls).toHaveLength(1));
    await call("PATCH", `/api/reminders/${r.id}`, { text: "second" });
    release();
    await ticking;
    expect((await call("GET", `/api/reminders/${r.id}`)).json).toMatchObject({ status: "parsing", title: null });
    await ctx.loop.tick();
    const planned = (await call("GET", `/api/reminders/${r.id}`)).json;
    expect(planned).toMatchObject({ status: "active", title: "second" });
    expect(planned.alerts.map((a: any) => a.message)).toEqual(["second"]);
  });

  it("a refusal turns into a question rather than a stuck reminder", async () => {
    const llm = new FakeModel().withPlan(() => null);
    const { ctx, call } = setup(llm);
    const r = (await call("POST", "/api/reminders", { text: "something", tz: TZ })).json;
    await ctx.loop.tick();
    expect((await call("GET", `/api/reminders/${r.id}`)).json.status).toBe("needs_input");
  });

  it("retries planning after a failure", async () => {
    let fail = true;
    const llm = new FakeModel().withPlan(() => {
      if (fail) throw new Error("overloaded");
      return { title: "T", eventDate: null, eventTime: null, eventDescription: null, alerts: [], question: null, reason: "" };
    });
    const { ctx, call } = setup(llm);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = (await call("POST", "/api/reminders", { text: "x", tz: TZ })).json;
    await ctx.loop.tick();
    expect((await call("GET", `/api/reminders/${r.id}`)).json.status).toBe("parsing");
    fail = false;
    await ctx.loop.tick();
    expect(llm.planCalls).toHaveLength(1); // waiting out the retry pause
    expect(await ctx.reminders.planPending(Date.now() + 120_000)).toBe(1);
    expect((await call("GET", `/api/reminders/${r.id}`)).json.status).toBe("active");
    err.mockRestore();
  });

  it("deletes a reminder with its alerts", async () => {
    const llm = planner();
    const { ctx, call } = setup(llm);
    const r = (await call("POST", "/api/reminders", { text: "gift", tz: TZ })).json;
    await ctx.loop.tick();
    expect((await call("DELETE", `/api/reminders/${r.id}`)).status).toBe(204);
    expect((await call("GET", "/api/reminders")).json.reminders).toEqual([]);
    expect(ctx.db.prepare("SELECT count(*) AS n FROM reminder_alerts").get()).toEqual({ n: 0 });
  });
});

describe("quick notes as reminders", () => {
  it("triage can suggest a reminder, and accepting it files the quick note", async () => {
    const llm = planner();
    llm.suggest = () => ({ action: "make_reminder", noteId: 5, folderId: 3, title: "ignored", reason: "Sounds like a reminder" });
    const { ctx, call } = setup(llm);
    const q = (await call("POST", "/api/quick-notes", { body: "pack charger before I leave Friday" })).json;
    await ctx.loop.tick();
    const [item] = (await call("GET", "/api/quick-notes")).json.items;
    expect(item.suggestion).toMatchObject({ action: "make_reminder", noteId: null, folderId: null, title: null, reason: "Sounds like a reminder" });

    const res = await call("POST", `/api/quick-notes/${q.id}/accept`, { action: "make_reminder", tz: TZ });
    expect(res.json).toMatchObject({ action: "make_reminder", reminder: { text: "pack charger before I leave Friday", tz: TZ, status: "parsing", sourceNoteId: q.id } });
    expect((await call("GET", "/api/quick-notes")).json.items).toEqual([]);
    expect(ctx.storage.getRecord(q.id)).toMatchObject({ quick_status: "filed", filed_into_note_id: null });
    expect((await call("GET", "/api/search?q=charger")).json.hits).toEqual([]);
    expect((await call("POST", `/api/quick-notes/${q.id}/accept`, { action: "make_reminder" })).status).toBe(404);
  });

  it("accepting with no body follows the suggestion; any quick note can be made a reminder", async () => {
    const llm = planner();
    llm.suggest = () => ({ action: "make_reminder", noteId: null, folderId: null, title: null, reason: "" });
    const { ctx, call } = setup(llm);
    const q = (await call("POST", "/api/quick-notes", { body: "call the dentist tomorrow" })).json;
    await ctx.loop.tick();
    expect((await call("POST", `/api/quick-notes/${q.id}/accept`)).json.action).toBe("make_reminder");

    const plain = setup();
    const q2 = (await plain.call("POST", "/api/quick-notes", { body: "renew passport" })).json;
    expect((await plain.call("POST", `/api/quick-notes/${q2.id}/accept`, { action: "make_reminder" })).json.reminder.text).toBe("renew passport");
  });
});

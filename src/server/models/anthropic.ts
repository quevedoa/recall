import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import type { AskDocument, AskEvent, LanguageModel, ReminderPlanDraft, ReminderPlanInput, TriageInput, TriageSuggestion } from "./types";

const ASK_SYSTEM =
  "You answer questions using only the user's personal notes, provided as documents. Cite the passages you rely on. If the notes do not contain the answer, say so briefly. Answer concisely in markdown.";

const TRIAGE_SYSTEM =
  "You file quick notes into a personal notes app. Given a quick note, candidate existing notes, and the folder outline, choose one action: append_to_note (the quick note clearly belongs in one candidate note; set note_id), new_note (it deserves its own note; set folder_id from the outline, or null for top level, and a short title without slashes or brackets), make_reminder (the note is something the person wants to be reminded to do at or before a particular time, such as 'call mom after my appointment Friday' or 'order Sam's gift before the 20th'; leave the ids and title null), or none (no confident placement). Only use ids that appear in the input. Give a one-sentence reason.";

const REMINDER_SYSTEM = `You plan reminders for one person. They describe something they want to be reminded of. You return the event it hinges on and a short series of alerts leading up to it, or after it when that is what they asked for. Each alert becomes a phone notification.

Dates and times
- The input gives the current local date and time, and a calendar of the coming days with their weekdays. Read relative dates ("Friday", "tomorrow", "next week", "in 3 days") off that calendar instead of computing them. "Friday" means the next Friday after today, or today if today is Friday and the time hasn't passed.
- A date without a year (e.g. "11/20", "Nov 20") means its next occurrence on or after today, which may be next year. Dates like 11/20 are month/day.
- Write dates as YYYY-MM-DD and times as 24-hour HH:MM, in the person's local time.
- Leave an alert's time null when no particular time matters; it will be sent at 09:00.

Choosing alerts
Pick lead times from what the task actually needs, not a fixed pattern. Guidelines:
- Buying something that has to be shipped or arrive by a date: about two weeks before, about 10 days before, about a week before marked urgent (the realistic last moment to order with normal shipping), and one last nudge a few days before (ordering with fast shipping or buying in a store).
- Preparing or packing for a trip or departure: the evening before (around 19:00-20:00) and the morning of, well before leaving.
- A call, message or errand tied to a time, or to "after" another event: at that moment. For "after my appointment" with no end time, about an hour after its start; if even the appointment time is unknown, around midday that day, plus a morning heads-up.
- Deadlines such as bills, forms or renewals: a few days before and the day before; urgent on the day.
- Birthdays and occasions with nothing to ship: a few days before to plan, and the morning of.
- Something simple at a stated time ("at 5pm", "in 2 hours"): one alert at that time.
Use 1 to 6 alerts, never in the past. Mark the last good moment urgent, early heads-ups gentle, the rest normal. Each message is one short sentence spoken to the person about what to do now (e.g. "Order Sam's birthday gift today so it arrives by the 20th."), not a description of the plan.

Other fields
- title: a short label of 2 to 6 words, e.g. "Sam's birthday gift".
- event_date / event_time: when the thing it hinges on happens (the birthday, the departure, the appointment). Null time for an all-day event, both null if there is no separate event.
- event_description: a few words naming that event, e.g. "Sam's birthday", or null.
- question: when the request gives no hint of which day it is about (e.g. "call mom after my appointment" with no date), don't guess a day: return no alerts and ask one short question, such as "When is your appointment?". If only the time of day is vague, pick a sensible default and mention it in the reason instead of asking. Use any earlier answers in the input.
- reason: one sentence explaining the plan.`;

const TriageSchema = z.object({
  action: z.enum(["append_to_note", "new_note", "make_reminder", "none"]),
  note_id: z.number().int().nullable(),
  folder_id: z.number().int().nullable(),
  title: z.string().nullable(),
  reason: z.string(),
});

const ReminderPlanSchema = z.object({
  title: z.string(),
  event_date: z.string().nullable(),
  event_time: z.string().nullable(),
  event_description: z.string().nullable(),
  alerts: z.array(
    z.object({
      date: z.string(),
      time: z.string().nullable(),
      message: z.string(),
      urgency: z.enum(["gentle", "normal", "urgent"]),
    }),
  ),
  question: z.string().nullable(),
  reason: z.string(),
});

export class AnthropicModel implements LanguageModel {
  readonly available = true;
  private client: Anthropic;

  constructor(
    apiKey: string,
    private askModel: string,
    private triageModel: string,
  ) {
    this.client = new Anthropic({ apiKey });
  }

  async *ask(question: string, documents: AskDocument[], signal: AbortSignal): AsyncIterable<AskEvent> {
    const stream = this.client.messages.stream(
      {
        model: this.askModel,
        max_tokens: 16000,
        system: ASK_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              ...documents.map((d) => ({
                type: "document" as const,
                source: { type: "text" as const, media_type: "text/plain" as const, data: d.text },
                title: d.title,
                citations: { enabled: true },
              })),
              { type: "text" as const, text: question },
            ],
          },
        ],
      },
      { signal },
    );
    for await (const event of stream) {
      if (event.type !== "content_block_delta") continue;
      if (event.delta.type === "text_delta") yield { type: "text", text: event.delta.text };
      else if (event.delta.type === "citations_delta" && event.delta.citation.type === "char_location") {
        yield { type: "citation", documentIndex: event.delta.citation.document_index, citedText: event.delta.citation.cited_text };
      }
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal") yield { type: "text", text: "\n\n_The model declined to answer._" };
  }

  async triage(input: TriageInput, signal?: AbortSignal): Promise<TriageSuggestion> {
    const response = await this.client.messages.parse(
      {
        model: this.triageModel,
        max_tokens: 16000,
        system: TRIAGE_SYSTEM,
        output_config: { format: zodOutputFormat(TriageSchema), effort: "low" },
        messages: [{ role: "user", content: JSON.stringify(input, null, 2) }],
      },
      { signal },
    );
    const out = response.parsed_output;
    if (response.stop_reason === "refusal" || !out) {
      return { action: "none", noteId: null, folderId: null, title: null, reason: "No suggestion" };
    }
    return { action: out.action, noteId: out.note_id, folderId: out.folder_id, title: out.title, reason: out.reason };
  }

  async planReminder(input: ReminderPlanInput, signal?: AbortSignal): Promise<ReminderPlanDraft | null> {
    const request = [
      `Now: ${input.now} (${input.timeZone})`,
      `Calendar:\n${input.calendar.join("\n")}`,
      `Remind me: ${input.text}`,
      input.answers.trim() && `Earlier questions and answers:\n${input.answers.trim()}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    const response = await this.client.messages.parse(
      {
        model: this.triageModel,
        max_tokens: 16000,
        system: REMINDER_SYSTEM,
        output_config: { format: zodOutputFormat(ReminderPlanSchema), effort: "low" },
        messages: [{ role: "user", content: request }],
      },
      { signal },
    );
    const out = response.parsed_output;
    if (response.stop_reason === "refusal" || !out) return null;
    return {
      title: out.title,
      eventDate: out.event_date,
      eventTime: out.event_time,
      eventDescription: out.event_description,
      alerts: out.alerts,
      question: out.question,
      reason: out.reason,
    };
  }
}

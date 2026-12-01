import { randomUUID } from "node:crypto";
import { z } from "zod";

export type TaskParser = (text: string, signal: AbortSignal, multiple: boolean) => Promise<unknown>;
export const maxParsedTasks = 5;

export const smartAddInput = z.strictObject({
  text: z.string().trim().min(1).max(2000),
});

export const parsedTaskSchema = z.strictObject({
  title: z.string().trim().min(1).max(180).refine((text) => !text.includes("\0")),
  description: z.string().trim().max(1200).refine((text) => !text.includes("\0")).nullable(),
});

export const parsedTaskBatchSchema = z.strictObject({
  tasks: z.array(parsedTaskSchema).min(1).max(maxParsedTasks),
});

type ParsedTask = z.infer<typeof parsedTaskSchema>;

function comparableText(text: string) {
  return text.toLowerCase().replace(/\s+/gu, " ").replace(/[.!?]+$/u, "").trim();
}

export function omitRepeatedDescription({ title, description }: ParsedTask): ParsedTask {
  return !description || comparableText(description) === comparableText(title)
    ? { title, description: null }
    : { title, description };
}

export function createSmartAddDraftStore() {
  const drafts = new Map<string, { userId: number; tasks: ParsedTask[]; expiresAt: number; saving?: boolean }>();
  const draftLifetimeMs = 5 * 60 * 1000;
  const maxDrafts = 256;

  return {
    add(userId: number, tasks: ParsedTask[]) {
      const now = performance.now();
      for (const [token, draft] of drafts) {
        if (draft.expiresAt > now && drafts.size < maxDrafts) {
          break;
        }
        drafts.delete(token);
      }
      const token = randomUUID();
      drafts.set(token, { userId, tasks, expiresAt: now + draftLifetimeMs });
      return token;
    },
    async save<T>(userId: number, token: string, write: (tasks: ParsedTask[]) => Promise<T>) {
      const draft = drafts.get(token);
      if (!draft || draft.expiresAt <= performance.now()) {
        drafts.delete(token);
        return;
      }
      if (draft.userId !== userId || draft.saving) return;

      draft.saving = true;
      try {
        const result = await write(draft.tasks);
        drafts.delete(token);
        return result;
      } finally {
        draft.saving = false;
      }
    },
  };
}

const taskJsonSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    description: { type: ["string", "null"] },
  },
  required: ["title", "description"],
  additionalProperties: false,
};

const taskBatchJsonSchema = {
  type: "object",
  properties: { tasks: { type: "array", items: taskJsonSchema } },
  required: ["tasks"],
  additionalProperties: false,
};

const groqReplySchema = z.object({
  choices: z.tuple([z.object({ message: z.object({ content: z.string() }) })]),
});

export function createGroqTaskParser(apiKey: string | undefined): TaskParser | undefined {
  const key = apiKey?.trim();
  if (!key) {
    return;
  }

  return async (text, signal, multiple) => {
    const instructions = multiple
      ? `Split distinct actions into separate tasks, keeping details with the action they belong to. Return between one and ${maxParsedTasks} tasks.`
      : "Turn the user's text into one task.";
    const formatting = [
      "Use a short, capitalized action title of at most 180 characters. Keep the words needed to identify the action and its object.",
      "Move supporting information such as where to buy something, what a call is about, or when to do an action into the description.",
      "Use null when there is no supporting information. Never repeat the title in the description or invent details.",
      'For "buy milk from the corner shop", use title "Buy milk" and description "From the corner shop."',
      'For "call the plumber about the kitchen sink leak", use title "Call the plumber" and description "About the kitchen sink leak."',
      'For "practice piano after lunch", use title "Practice piano" and description "After lunch."',
      'For "buy milk", use title "Buy milk" and a null description because there is no supporting detail.',
      'For "look at the calendar", use title "Look at the calendar" and a null description. Keep phrases that are part of the action.',
    ].join(" ");
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      signal,
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        reasoning_effort: "low",
        max_completion_tokens: multiple ? 2048 : 1024,
        messages: [
          {
            role: "system",
            content: `${instructions} ${formatting}`,
          },
          { role: "user", content: text },
        ],
        response_format: {
          type: "json_schema",
          json_schema: multiple
            ? { name: "parsed_task_list", strict: true, schema: taskBatchJsonSchema }
            : { name: "parsed_task", strict: true, schema: taskJsonSchema },
        },
      }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Groq did not accept the request.");
    }

    const reply = groqReplySchema.safeParse(await response.json());
    if (reply.success) {
      try {
        return JSON.parse(reply.data.choices[0].message.content);
      } catch {
        return;
      }
    }
  };
}

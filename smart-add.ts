import { z } from "zod";

export type TaskParser = (text: string, signal: AbortSignal, multiple: boolean) => Promise<unknown>;
export const maxParsedTasks = 5;

export const smartAddInput = z.strictObject({
  text: z.string().trim().min(1).max(2000),
});

export const parsedTaskSchema = z.strictObject({
  title: z.string().trim().min(1).max(180),
  description: z.string().trim().max(1200).nullable(),
});

export const parsedTaskBatchSchema = z.strictObject({
  tasks: z.array(parsedTaskSchema).min(1).max(maxParsedTasks),
});

export const smartAddBatchSchema = parsedTaskBatchSchema.extend({
  source: z.literal("smart_add"),
});

const taskDetail = /^(\S+\s+\S.*?)\s+((?:about|from)\s+\S.*|(?:at|by|before|after)\s+(?:\d|noon\b|midnight\b).*)$/iu;

function comparableText(text: string) {
  return text.toLowerCase().replace(/\s+/gu, " ").replace(/[.!?]+$/u, "").trim();
}

function capitalizeDetail(text: string) {
  return text[0].toUpperCase() + text.slice(1);
}

export function cleanParsedTask(task: z.infer<typeof parsedTaskSchema>) {
  let { title, description } = task;
  if (!description || comparableText(description) === comparableText(title)) {
    description = null;
  }

  const titleParts = taskDetail.exec(title);
  if (titleParts) {
    const [, action, detail] = titleParts;
    const detailValue = detail.replace(/^\S+\s+/u, "");
    if (!description || ` ${comparableText(description)} `.includes(` ${comparableText(detailValue)} `)) {
      title = action;
      description ??= capitalizeDetail(detail);
    }
  }

  const descriptionParts = description && taskDetail.exec(description);
  if (descriptionParts && comparableText(descriptionParts[1]) === comparableText(title)) {
    description = capitalizeDetail(descriptionParts[2]);
  }

  return { title, description };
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
      "Start each title with a capital letter and use a short action phrase of at most 180 characters.",
      "If the user gives a time, location, reason, topic, or other supporting detail, include it in the description.",
      "Keep the title focused on the action and what it applies to. Do not invent information.",
      "Write only supporting details in the description and skip any repetition of the title.",
      'For "practice piano after lunch", use title "Practice piano" and description "After lunch."',
      'For "email Maya about the slides", use title "Email Maya" and description "Ask about the slides."',
      'For "buy milk", use title "Buy milk" and a null description because there is no supporting detail.',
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

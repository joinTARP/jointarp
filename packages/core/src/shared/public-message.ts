import { z } from "zod";

import { mentionsSchema } from "./mentions";

export const publicMessageAuthorSchema = z.object({
  kind: z.enum(["player", "companion", "host", "npc"]),
  id: z.string().min(1),
  label: z.string().min(1),
  path: z.string().min(1).optional(),
});
export type PublicMessageAuthor = z.infer<typeof publicMessageAuthorSchema>;

export const messageDraftSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
  intent: z.enum(["chat", "action"]),
  mentions: mentionsSchema.optional(),
});
export type MessageDraft = z.infer<typeof messageDraftSchema>;

export const messageContentSchema = messageDraftSchema.extend({
  author: publicMessageAuthorSchema,
  mentions: mentionsSchema,
  // 仅移动卡允许空正文。
  text: z.string().max(20_000),
});

export function makePublicMessage(
  author: PublicMessageAuthor,
  draft: MessageDraft,
  movement = false,
) {
  const message = messageContentSchema.parse({ ...draft, author, mentions: draft.mentions ?? [] });
  if (!movement || message.text.trim())
    message.text = messageDraftSchema.shape.text.parse(message.text);
  if (message.mentions?.length) message.intent = "chat";
  if (message.intent === "action" && (author.kind === "host" || author.kind === "npc"))
    throw new Error("主持不能提交行动");
  return message;
}

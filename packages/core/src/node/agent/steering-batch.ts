import { z } from "zod";

import { agentRunSchema, piMessageReferenceSchema, steeringEntrySchema } from "../../shared/game";

export const steeringCustomType = "tarp:host-steering";
export const steeringBatchSchema = z.object({
  id: z.string().uuid(),
  runId: z.string().uuid(),
  previousRunId: z.string().uuid().nullable(),
  entries: z.array(steeringEntrySchema).min(1).max(5),
  nextRun: agentRunSchema,
  prompt: z.string(),
});
export type SteeringBatch = z.infer<typeof steeringBatchSchema>;
export const receivedSteeringSchema = z.object({
  batch: steeringBatchSchema,
  reference: piMessageReferenceSchema,
});
export type ReceivedSteering = z.infer<typeof receivedSteeringSchema>;

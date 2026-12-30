import { z } from "zod";

/** SDP 与 ICE 候选的受限信令格式；独立于原生模块，便于入口在加载原生库前校验。 */
export const signalSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("description"),
    type: z.enum(["offer", "answer"]),
    sdp: z.string().min(1).max(64_000),
  }),
  z.object({
    kind: z.literal("candidate"),
    candidate: z.string().min(1).max(4096),
    mid: z.string().max(256),
  }),
]);
export type PeerSignal = z.infer<typeof signalSchema>;

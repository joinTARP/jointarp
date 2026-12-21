import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { Runtime } from "../game/chat/types";
import type { AcpAgentCommand } from "./acp-client";
import { createAcpRuntime } from "./acp-runtime";
import { createPiRuntime } from "./pi-runtime";

export function createHybridRuntime(options: {
  modelRuntime: () => Promise<ModelRuntime>;
  acpAgents?: Record<string, Omit<AcpAgentCommand, "cwd"> & { cwd?: string }>;
}): Runtime {
  const pi = createPiRuntime({ modelRuntime: options.modelRuntime });
  const acp = new Map(
    Object.entries(options.acpAgents ?? {}).map(([providerId, agent]) => [
      providerId,
      createAcpRuntime({
        providerId,
        agent: { ...agent, cwd: agent.cwd ?? process.cwd() },
      }),
    ]),
  );
  return {
    history: pi.history,
    handlesInputReceipt: (config) => acp.has(config.provider),
    closeRoom: async (room) => {
      await Promise.all([
        pi.closeRoom?.(room),
        ...[...acp.values()].map((runtime) => runtime.closeRoom?.(room)),
      ]);
    },
    run: (args) => acp.get(args.config.provider)?.run(args) ?? pi.run(args),
  };
}

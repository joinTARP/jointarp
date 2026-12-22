import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

import type { Runtime } from "../game/chat/types";
import type { AcpAgentCommand } from "./acp-client";
import { PiHistory } from "./pi-history";
import { PiSessionCache } from "./pi-session-cache";

export function createHybridRuntime(options: {
  modelRuntime: () => Promise<ModelRuntime>;
  acpAgents?: Record<string, Omit<AcpAgentCommand, "cwd"> & { cwd?: string }>;
}): Runtime {
  const sessions = new PiSessionCache();
  const history = new PiHistory(sessions);
  const acpConfigs = new Map(
    Object.entries(options.acpAgents ?? {}).map(([providerId, agent]) => [
      providerId,
      { ...agent, cwd: agent.cwd ?? process.cwd() },
    ]),
  );

  // 延迟加载 pi-runtime 与 acp-runtime，冷启动与纯浏览场景不引入 pi-coding-agent（~54 MB RSS）。
  let piPromise: Promise<Runtime> | undefined;
  const acpRuntimes = new Map<string, Promise<Runtime>>();

  const getPi = () => {
    piPromise ??= import("./pi-runtime")
      .then(({ createPiRuntime }) =>
        createPiRuntime({ modelRuntime: options.modelRuntime, sessions }),
      )
      .catch((error) => {
        piPromise = undefined;
        throw error;
      });
    return piPromise;
  };

  const getAcp = (providerId: string) => {
    const agent = acpConfigs.get(providerId);
    if (!agent) return undefined;
    let runtime = acpRuntimes.get(providerId);
    if (!runtime) {
      runtime = import("./acp-runtime")
        .then(({ createAcpRuntime }) => createAcpRuntime({ providerId, agent }))
        .catch((error) => {
          acpRuntimes.delete(providerId);
          throw error;
        });
      acpRuntimes.set(providerId, runtime);
    }
    return runtime;
  };

  return {
    history,
    handlesInputReceipt: (config) => acpConfigs.has(config.provider),
    closeRoom: async (room) => {
      const tasks: Promise<void>[] = [sessions.closeRoom(room)];
      if (piPromise) tasks.push(piPromise.then((runtime) => runtime.closeRoom?.(room)));
      for (const promise of acpRuntimes.values())
        tasks.push(promise.then((runtime) => runtime.closeRoom?.(room)));
      await Promise.all(tasks);
    },
    run: async (args) => {
      const acp = getAcp(args.config.provider);
      const runtime = acp ? await acp : await getPi();
      return runtime.run(args);
    },
  };
}

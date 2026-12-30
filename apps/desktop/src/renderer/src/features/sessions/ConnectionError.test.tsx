import { expect, test, mock } from "bun:test";

import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToReadableStream } from "react-dom/server";

import {
  COPY_FEEDBACK_RESET_MS,
  ConnectionError,
  createCopyFeedbackController,
  type CopyFeedbackTimers,
} from "./ConnectionError";
mock.module("../../desktop-rpc", () => ({
  desktopRpc: {
    lan: {
      watchProgress: async () =>
        (async function* () {
          yield { progress: null };
        })(),
    },
  },
  desktopOrpc: {},
}));
const {
  OnlineConnectionProgress,
  computeElapsedSeconds,
  nextElapsedTickDelay,
  resolveConnectionSteps,
} = await import("./OnlineConnectionProgress");

test("直连超时显示行动提示，原始状态收在默认关闭的诊断详情中，无错误码时原样展示文案", async () => {
  const message = "联机握手超时；P2P=connecting，ICE=checking，通道=0/2";
  const stream = await renderToReadableStream(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectionError
        message={message}
        error={{ data: { code: "HANDSHAKE_TIMEOUT", detail: message } }}
      />
      <ConnectionError message="本机已有同名存档，不能作为访客加入" />
      <ConnectionError message="联机握手超时；仅有文案" />
    </QueryClientProvider>,
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  expect(html).toContain("没能连上对方的电脑");
  expect(html).toContain("手机热点");
  expect(html).toContain("诊断详情");
  expect(html).toContain("复制诊断信息");
  expect(html).toContain("ICE=checking");
  expect(html).not.toMatch(/<details[^>]*\bopen/);
  expect(html).not.toMatch(/role="alert"[^>]*>[^<]*ICE=/);
  expect(html).toContain("本机已有同名存档，不能作为访客加入");
  expect(html).toMatch(/role="alert"[^>]*>联机握手超时；仅有文案</);
  expect(html.match(/没能连上对方的电脑/g)).toHaveLength(1);
});

test("结构化诊断错误优先按错误码映射行动提示并折叠详情，不依赖中文前缀", async () => {
  const orpcError = new ORPCError("PRECONDITION_FAILED", {
    message: "handshake failed",
    data: {
      code: "HANDSHAKE_TIMEOUT",
      detail: "P2P=connecting，ICE=failed，通道=0/2",
    },
  });
  const plainCases = [
    {
      error: {
        data: { code: "HOST_NEGOTIATION_TIMEOUT", detail: "wait-offer timeout 15s" },
      },
      expectedSummary: "未收到房主响应，请让房主重新开放房间后再加入。",
      expectedDetail: "wait-offer timeout 15s",
    },
    {
      error: {
        data: { code: "COORDINATOR_TIMEOUT", detail: "ws connect timeout" },
      },
      expectedSummary: "连接联机服务超时，请检查网络后重试。",
      expectedDetail: "ws connect timeout",
    },
    {
      error: {
        data: { code: "PEER_DISCONNECTED", detail: "datachannel closed" },
      },
      expectedSummary: "与对方的连接已断开，请重新加入房间。",
      expectedDetail: "datachannel closed",
    },
  ] as const;

  const stream = await renderToReadableStream(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectionError message={orpcError.message} error={orpcError} />
      {plainCases.map((item) => (
        <ConnectionError key={item.error.data.code} message="generic error" error={item.error} />
      ))}
    </QueryClientProvider>,
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  expect(html).toContain("没能连上对方的电脑，请尝试让一方切换到手机热点后重试。");
  expect(html).toContain("ICE=failed");
  expect(html).not.toMatch(/role="alert"[^>]*>[^<]*handshake failed/);
  expect(html).not.toMatch(/<details[^>]*\bopen/);
  for (const item of plainCases) {
    expect(html).toContain(item.expectedSummary);
    expect(html).toContain(item.expectedDetail);
  }
});

test("连接进度解释当前动作，技术信息默认收起", async () => {
  const client = new QueryClient();
  client.setQueryData(["online-progress", "012345"], {
    stage: "connecting",
    startedAt: Date.now(),
    detail: "已收集 5 个本机候选，收到 3 个对方候选；数据通道 0/2",
  });
  const stream = await renderToReadableStream(
    <QueryClientProvider client={client}>
      <OnlineConnectionProgress target="012345" />
    </QueryClientProvider>,
  );
  await stream.allReady;
  const html = await new Response(stream).text();
  expect(html).toContain("已联系上房主，正在建立游戏连接");
  expect(html).toContain("已收集 5 个本机候选");
  expect(html).toContain("数据通道 0/2");
  expect(html).toContain("连接详情");
  expect(html).not.toMatch(/<details[^>]*\bopen/);
  expect(html).not.toMatch(/role="status"[^>]*>[^<]*候选/);
});

function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, { callback: () => void; ms: number }>();
  const cleared: number[] = [];
  const timers: CopyFeedbackTimers = {
    setTimeout(callback, ms) {
      const id = nextId++;
      scheduled.set(id, { callback, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(timer) {
      const id = timer as unknown as number;
      if (scheduled.delete(id)) cleared.push(id);
    },
  };
  return {
    timers,
    scheduled,
    cleared,
    run(id: number) {
      const entry = scheduled.get(id);
      if (!entry) return false;
      scheduled.delete(id);
      entry.callback();
      return true;
    },
  };
}

test("复制诊断信息成功后 2 秒自动复位，重复复制会重置计时器", () => {
  const states: boolean[] = [];
  const fake = createFakeTimers();
  const controller = createCopyFeedbackController(
    (copied) => states.push(copied),
    COPY_FEEDBACK_RESET_MS,
    fake.timers,
  );

  controller.start();
  controller.succeed();
  expect(states).toEqual([false, true]);
  expect(fake.scheduled.size).toBe(1);
  expect(fake.scheduled.get(1)?.ms).toBe(2000);

  // 未到 2 秒再次点击复制：清理旧计时器并重新计时
  controller.start();
  expect(fake.cleared).toEqual([1]);
  expect(fake.scheduled.size).toBe(0);
  expect(states).toEqual([false, true, false]);

  controller.succeed();
  expect(states).toEqual([false, true, false, true]);
  expect(fake.scheduled.size).toBe(1);
  expect(fake.scheduled.get(2)?.ms).toBe(2000);

  // 旧计时器已被取消，触发新计时器后自动恢复为未复制
  expect(fake.run(1)).toBe(false);
  expect(fake.run(2)).toBe(true);
  expect(states).toEqual([false, true, false, true, false]);
});

test("复制反馈控制器在卸载时清理计时器并忽略后续回调，避免状态泄漏", () => {
  const states: boolean[] = [];
  const fake = createFakeTimers();
  const controller = createCopyFeedbackController(
    (copied) => states.push(copied),
    COPY_FEEDBACK_RESET_MS,
    fake.timers,
  );

  controller.succeed();
  expect(states).toEqual([true]);
  expect(fake.scheduled.size).toBe(1);

  controller.dispose();
  expect(fake.cleared).toEqual([1]);
  expect(fake.scheduled.size).toBe(0);

  // 卸载后异步复制完成也不再触发状态更新或新建计时器
  controller.start();
  controller.succeed();
  expect(states).toEqual([true]);
  expect(fake.scheduled.size).toBe(0);
});

test("复制反馈控制器使用默认真实计时器也能按时复位", async () => {
  const states: boolean[] = [];
  const controller = createCopyFeedbackController((copied) => states.push(copied), 20);
  controller.succeed();
  expect(states).toEqual([true]);
  await Bun.sleep(50);
  expect(states).toEqual([true, false]);
  controller.dispose();
});

test("连接进度按房主/客机区分步骤映射，等待秒数平滑计算且不出现负数", () => {
  expect(resolveConnectionSteps("coordinator", true)).toEqual([
    { id: "service", label: "连接服务", state: "current" },
    { id: "room", label: "准备房间", state: "upcoming" },
  ]);
  expect(resolveConnectionSteps("ice", true)).toEqual([
    { id: "service", label: "连接服务", state: "done" },
    { id: "room", label: "准备房间", state: "current" },
  ]);
  expect(resolveConnectionSteps("connected", true)).toEqual([
    { id: "service", label: "连接服务", state: "done" },
    { id: "room", label: "准备房间", state: "done" },
  ]);

  expect(resolveConnectionSteps("ice", false).map((step) => step.state)).toEqual([
    "current",
    "upcoming",
    "upcoming",
    "upcoming",
  ]);
  expect(resolveConnectionSteps("signaling", false).map((step) => step.state)).toEqual([
    "done",
    "current",
    "upcoming",
    "upcoming",
  ]);
  expect(resolveConnectionSteps("authenticating", false).map((step) => step.state)).toEqual([
    "done",
    "done",
    "current",
    "upcoming",
  ]);
  expect(resolveConnectionSteps("approval", false).map((step) => step.state)).toEqual([
    "done",
    "done",
    "done",
    "current",
  ]);
  expect(resolveConnectionSteps("connected", false).map((step) => step.state)).toEqual([
    "done",
    "done",
    "done",
    "done",
  ]);

  expect(computeElapsedSeconds(2000, 1500)).toBe(0);
  expect(computeElapsedSeconds(2000, 5999)).toBe(3);
  expect(nextElapsedTickDelay(1000, 1400)).toBe(620);
  expect(nextElapsedTickDelay(1000, 900)).toBe(1000);
});

test("连接进度渲染步骤指示器、tabular-nums 计时与房主模式双步骤", async () => {
  const client = new QueryClient();
  client.setQueryData(["online-progress", "guest-code"], {
    stage: "connecting",
    startedAt: Date.now() - 4200,
  });
  client.setQueryData(["online-progress", "host-room"], {
    stage: "ice",
    startedAt: Date.now() - 1200,
  });

  const guestStream = await renderToReadableStream(
    <QueryClientProvider client={client}>
      <OnlineConnectionProgress target="guest-code" />
    </QueryClientProvider>,
  );
  await guestStream.allReady;
  const guestHtml = await new Response(guestStream).text();
  expect(guestHtml).toContain("grid-cols-4");
  expect(guestHtml).toContain("连接服务");
  expect(guestHtml).toContain("联系房主");
  expect(guestHtml).toContain("建立连接");
  expect(guestHtml).toContain("等待同意");
  expect(guestHtml).toMatch(/aria-current="step"[^>]*data-state="current"[\s\S]*?建立连接/);
  expect(guestHtml).toContain("tabular-nums");
  expect(guestHtml).toContain("motion-reduce:animate-none");
  expect(guestHtml).toContain("motion-reduce:transition-none");

  const hostStream = await renderToReadableStream(
    <QueryClientProvider client={client}>
      <OnlineConnectionProgress target="host-room" hosting />
    </QueryClientProvider>,
  );
  await hostStream.allReady;
  const hostHtml = await new Response(hostStream).text();
  expect(hostHtml).toContain("grid-cols-2");
  expect(hostHtml).toContain("连接服务");
  expect(hostHtml).toContain("准备房间");
  expect(hostHtml).not.toContain("联系房主");
  expect(hostHtml).toMatch(/aria-current="step"[^>]*data-state="current"[\s\S]*?准备房间/);
});

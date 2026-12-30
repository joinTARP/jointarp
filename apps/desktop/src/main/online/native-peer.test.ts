import { afterAll, expect, test } from "bun:test";

import { useFakeTimers, useRealTimers, advanceTimersByTime } from "@jointarp/module/testing/async";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/message-port";
import type { RouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/message-port";
import native, { type DataChannel, type PeerConnection } from "node-datachannel";

import { createProbeRouter, type ProbeRouter } from "../../../scripts/p2p-probe/router";
import { verify } from "../../../scripts/p2p-probe/verify";
import { Coordinator } from "./coordinator";
import { coordinatorFixture } from "./coordinator.fixture";
import { NativeChannelStream, NativePeer, type PeerSignal } from "./native-peer";
import { OnlineError } from "./online-error";

afterAll(() => native.cleanup());

test("原生连接：中文大帧、订阅取消、关闭后拒绝调用，另一玩家仍可通信", async () => {
  function pair() {
    const pending: PeerSignal[] = [];
    let host: NativePeer | undefined;
    const player = new NativePeer({
      initiator: true,
      iceServers: [],
      onSignal: (signal) => {
        if (host) host.receiveSignal(signal);
        else pending.push(signal);
      },
    });
    host = new NativePeer({
      initiator: false,
      iceServers: [],
      onSignal: (signal) => player.receiveSignal(signal),
    });
    for (const signal of pending) host.receiveSignal(signal);
    return { host, player };
  }
  const first = pair();
  const second = pair();
  try {
    async function client(pair: { host: NativePeer; player: NativePeer }) {
      const [host, player] = await Promise.all([pair.host.ready, pair.player.ready]);
      new RPCHandler(createProbeRouter()).upgrade(host);
      return createORPCClient<RouterClient<ProbeRouter>>(new RPCLink({ port: player }));
    }
    const [a, b] = await Promise.all([client(first), client(second)]);
    const [resourcesOut, resourcesIn] = await Promise.all([
      first.player.resourcesReady,
      first.host.resourcesReady,
    ]);
    let resourcesComplete = false;
    const payload = new Uint8Array(2 * 1024 * 1024).fill(123);
    const transferred = new Promise<unknown>((resolve) =>
      resourcesIn.addEventListener(
        "message",
        (event) => {
          resourcesComplete = true;
          resolve((event as MessageEvent).data);
        },
        { once: true },
      ),
    );
    resourcesOut.postMessage(payload);
    expect(await a.echo("资源传输中仍可聊天")).toBe("资源传输中仍可聊天");
    expect(resourcesComplete).toBe(false);
    expect(await verify(a)).toHaveLength(4);
    expect(Buffer.from((await transferred) as Uint8Array).equals(Buffer.from(payload))).toBe(true);
    expect(first.player.selectedCandidatePair()?.local.type).toBe("host");
    first.host.close();
    await expect(a.echo("已断线", { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    expect(await b.echo("另一玩家仍在线")).toBe("另一玩家仍在线");
    expect(() =>
      second.player.receiveSignal({ kind: "description", type: "answer", sdp: "x" }),
    ).toThrow("重复握手");
  } finally {
    first.host.close();
    first.player.close();
    second.host.close();
    second.player.close();
  }
}, 15_000);

test("握手前限制非法信令和候选队列，主动关闭结束等待", async () => {
  const peer = new NativePeer({ initiator: false, iceServers: [], onSignal: () => {} });
  try {
    expect(() =>
      peer.receiveSignal({ kind: "description", type: "answer", sdp: "x".repeat(64_001) }),
    ).toThrow();
    for (let i = 0; i < 128; i++)
      peer.receiveSignal({ kind: "candidate", candidate: "pending", mid: "0" });
    expect(() =>
      peer.receiveSignal({ kind: "candidate", candidate: "overflow", mid: "0" }),
    ).toThrow("数量超限");
    peer.close();
    await expect(peer.ready).rejects.toThrow("已关闭");
  } finally {
    peer.close();
  }
});

test("原生通道承载最大房间状态编码帧，分块重组不损坏内容", async () => {
  const pending: PeerSignal[] = [];
  let host: NativePeer | undefined;
  const player = new NativePeer({
    initiator: true,
    iceServers: [],
    onSignal: (signal) => {
      if (host) host.receiveSignal(signal);
      else pending.push(signal);
    },
  });
  host = new NativePeer({
    initiator: false,
    iceServers: [],
    onSignal: (signal) => player.receiveSignal(signal),
  });
  try {
    for (const signal of pending) host.receiveSignal(signal);
    const [sender, receiver] = await Promise.all([player.ready, host.ready]);
    const payload = JSON.stringify({
      payload: Buffer.alloc(10 * 1024 * 1024, 123).toString("base64"),
    });
    const received = new Promise<unknown>((resolve) =>
      receiver.addEventListener("message", (event) => resolve((event as MessageEvent).data), {
        once: true,
      }),
    );
    sender.postMessage(payload);
    expect(await received).toBe(payload);
  } finally {
    host.close();
    player.close();
  }
}, 10_000);

test("握手超时保留诊断状态，错误不泄漏候选地址", async () => {
  useFakeTimers();
  const peer = new NativePeer({ initiator: false, iceServers: [], onSignal: () => {} });
  try {
    peer.receiveSignal({ kind: "candidate", candidate: "private-address", mid: "0" });
    const error = peer.ready.catch((error: Error) => error);
    advanceTimersByTime(30_000);
    const failure = await error;
    expect(failure).toBeInstanceOf(OnlineError);
    expect((failure as OnlineError).code).toBe("HANDSHAKE_TIMEOUT");
    const message = (failure as Error).message;
    expect(message).toContain("联机握手超时");
    expect(message).toContain("候选发送/接收=0/1");
    expect(message).toContain("描述发送/接收=0/0");
    expect(message).toContain("通道=0/2");
    expect(message).not.toContain("private-address");
    await expect(peer.resourcesReady).rejects.toThrow("联机握手超时");
  } finally {
    useRealTimers();
    peer.close();
  }
});

test("瞬态 disconnected 在宽限期内恢复不关闭，超时或 failed 才关闭", () => {
  useFakeTimers();
  function createMockPeer() {
    let onState: ((state: string) => void) | undefined;
    let closed = false;
    const mock = {
      onLocalDescription: () => {},
      onLocalCandidate: () => {},
      onIceStateChange: () => {},
      onGatheringStateChange: () => {},
      onStateChange: (cb: (state: string) => void) => {
        onState = cb;
      },
      onDataChannel: () => {},
      close: () => {
        closed = true;
      },
    } as unknown as PeerConnection;
    return {
      mock,
      emitState: (state: string) => onState?.(state),
      isNativeClosed: () => closed,
    };
  }
  try {
    const recoverable = createMockPeer();
    const peerA = new NativePeer({
      initiator: false,
      iceServers: [],
      onSignal: () => {},
      disconnectGraceMs: 500,
      createPeer: () => recoverable.mock,
    });
    recoverable.emitState("connected");
    recoverable.emitState("disconnected");
    advanceTimersByTime(499);
    expect(peerA.isClosed).toBe(false);
    recoverable.emitState("connected");
    advanceTimersByTime(5_000);
    expect(peerA.isClosed).toBe(false);
    recoverable.emitState("disconnected");
    advanceTimersByTime(500);
    expect(peerA.isClosed).toBe(true);
    expect(recoverable.isNativeClosed()).toBe(true);

    const failing = createMockPeer();
    const peerB = new NativePeer({
      initiator: false,
      iceServers: [],
      onSignal: () => {},
      disconnectGraceMs: 500,
      createPeer: () => failing.mock,
    });
    failing.emitState("disconnected");
    advanceTimersByTime(100);
    expect(peerB.isClosed).toBe(false);
    failing.emitState("failed");
    expect(peerB.isClosed).toBe(true);

    const manual = createMockPeer();
    const peerC = new NativePeer({
      initiator: false,
      iceServers: [],
      onSignal: () => {},
      disconnectGraceMs: 500,
      createPeer: () => manual.mock,
    });
    manual.emitState("disconnected");
    peerC.close();
    advanceTimersByTime(1_000);
    expect(peerC.isClosed).toBe(true);
  } finally {
    useRealTimers();
  }
});

test("resourcePort 异常关闭不连坐主通道，主通道关闭和 peer.close 仍完整清理", async () => {
  function pair() {
    const pending: PeerSignal[] = [];
    let host: NativePeer | undefined;
    const player = new NativePeer({
      initiator: true,
      iceServers: [],
      onSignal: (signal) => {
        if (host) host.receiveSignal(signal);
        else pending.push(signal);
      },
    });
    host = new NativePeer({
      initiator: false,
      iceServers: [],
      onSignal: (signal) => player.receiveSignal(signal),
    });
    for (const signal of pending) host.receiveSignal(signal);
    return { host, player };
  }
  const a = pair();
  const b = pair();
  try {
    const [hostPort, playerPort, hostRes, playerRes] = await Promise.all([
      a.host.ready,
      a.player.ready,
      a.host.resourcesReady,
      a.player.resourcesReady,
    ]);
    new RPCHandler(createProbeRouter()).upgrade(hostPort);
    const client = createORPCClient<RouterClient<ProbeRouter>>(new RPCLink({ port: playerPort }));

    let hostResClosed = false;
    hostRes.addEventListener("close", () => {
      hostResClosed = true;
    });
    playerRes.close();
    for (let i = 0; i < 100 && !hostResClosed; i++) await Bun.sleep(10);
    expect(hostResClosed).toBe(true);
    expect(a.host.isClosed).toBe(false);
    expect(a.player.isClosed).toBe(false);
    expect(await client.echo("资源通道关闭后主通道继续")).toBe("资源通道关闭后主通道继续");

    playerPort.close();
    expect(a.player.isClosed).toBe(true);

    const [bPort, bRes] = await Promise.all([b.host.ready, b.host.resourcesReady]);
    await Promise.all([b.player.ready, b.player.resourcesReady]);
    let mainClosed = false;
    let resClosed = false;
    bPort.addEventListener("close", () => {
      mainClosed = true;
    });
    bRes.addEventListener("close", () => {
      resClosed = true;
    });
    b.host.close();
    expect(mainClosed).toBe(true);
    expect(resClosed).toBe(true);
  } finally {
    a.host.close();
    a.player.close();
    b.host.close();
    b.player.close();
  }
}, 15_000);

test("NativeChannelStream.onDrain 事件驱动背压、限速与取消/关闭即时唤醒", async () => {
  function fakeChannel() {
    let buffered = 0;
    let threshold = -1;
    let onLow: (() => void) | undefined;
    let open = true;
    const channel = {
      isOpen: () => open,
      bufferedAmount: () => buffered,
      setBufferedAmountLowThreshold: (size: number) => {
        threshold = size;
      },
      onBufferedAmountLow: (cb: () => void) => {
        onLow = cb;
      },
      sendMessageBinary: (data: Uint8Array) => {
        buffered += data.length;
        return true;
      },
      onMessage: () => {},
      onClosed: () => {},
      onError: () => {},
      close: () => {
        open = false;
      },
    } as unknown as DataChannel;
    return {
      channel,
      getThreshold: () => threshold,
      setBuffered: (size: number) => {
        buffered = size;
      },
      emitLow: () => onLow?.(),
    };
  }

  const main = fakeChannel();
  const stream = new NativeChannelStream(main.channel, false);
  expect(main.getThreshold()).toBe(256 * 1024 - 1);
  main.setBuffered(256 * 1024);
  let drained = false;
  const controller = new AbortController();
  const waiting = stream.onDrain({ signal: controller.signal }).then(() => {
    drained = true;
  });
  await Bun.sleep(15);
  expect(drained).toBe(false);
  main.setBuffered(128 * 1024);
  main.emitLow();
  await waiting;
  expect(drained).toBe(true);

  main.setBuffered(256 * 1024);
  const abortController = new AbortController();
  const aborted = stream.onDrain({ signal: abortController.signal });
  abortController.abort(Error("手动取消"));
  await expect(aborted).rejects.toThrow("手动取消");

  const closing = stream.onDrain({ signal: new AbortController().signal });
  stream.abort(Error("主动中断"));
  await expect(closing).rejects.toThrow("等待发送时数据通道关闭");

  const res = fakeChannel();
  const resourceStream = new NativeChannelStream(res.channel, true);
  expect(resourceStream.send(new Uint8Array(64 * 1024))).toBe(false);
  res.setBuffered(0);
  const start = performance.now();
  await resourceStream.onDrain({ signal: new AbortController().signal });
  expect(performance.now() - start).toBeGreaterThanOrEqual(20);
  resourceStream.abort(Error("done"));
});

test("Coordinator：ping/pong 活性探测、房主断线自动重连复用 ICE，以及离线不发 decision", async () => {
  const fixture = coordinatorFixture();
  let host: Coordinator | undefined;
  let guest: Coordinator | undefined;
  try {
    host = await Coordinator.create({
      base: fixture.base,
      onPeer: () => {},
      timing: {
        pingIntervalMs: 40,
        pongTimeoutMs: 40,
        reconnectBackoffMs: [30, 60],
        reconnectWindowMs: 1_500,
      },
    });
    expect(host.online).toBe(true);
    expect(fixture.stats().iceRequests).toBe(1);

    for (let i = 0; i < 30 && fixture.stats().pings === 0; i++) await Bun.sleep(15);
    expect(fixture.stats().pings).toBeGreaterThanOrEqual(1);
    expect(host.online).toBe(true);

    fixture.setReplyPong(false);
    for (let i = 0; i < 40 && host.online; i++) await Bun.sleep(15);
    expect(host.online).toBe(false);
    expect(host.error).toContain("正在尝试重连");

    fixture.setReplyPong(true);
    for (let i = 0; i < 40 && !host.online; i++) await Bun.sleep(15);
    expect(host.online).toBe(true);
    expect(host.error).toBeUndefined();
    expect(fixture.stats().hostConnects).toBeGreaterThanOrEqual(2);
    expect(fixture.stats().iceRequests).toBe(1);

    // 离线期间关闭 peer 不应发送 /decision；恢复在线后不产生陈旧 decision。
    guest = await Coordinator.join({
      base: fixture.base,
      code: fixture.code,
      onPeer: () => {},
      iceServers: [],
    });
    for (let i = 0; i < 40 && host.peers.size === 0; i++) await Bun.sleep(15);
    expect(host.peers.size).toBe(1);
    const decisionsBefore = fixture.decisions.length;
    fixture.disconnect();
    for (let i = 0; i < 40 && host.online; i++) await Bun.sleep(15);
    expect(host.online).toBe(false);
    for (const peer of host.peers.values()) peer.close();
    await Bun.sleep(40);
    expect(fixture.decisions.length).toBe(decisionsBefore);
  } finally {
    guest?.close();
    host?.close();
    await fixture.close();
  }
}, 10_000);

test("Coordinator：404、room-closed 或超过重连窗口时停止重连并保留清晰错误", async () => {
  const fixture404 = coordinatorFixture();
  let host404: Coordinator | undefined;
  try {
    host404 = await Coordinator.create({
      base: fixture404.base,
      onPeer: () => {},
      iceServers: [],
      timing: { reconnectBackoffMs: [20, 40], reconnectWindowMs: 1_000 },
    });
    fixture404.dropHost(404);
    for (let i = 0; i < 40 && !host404.error?.includes("404"); i++) await Bun.sleep(15);
    expect(host404.online).toBe(false);
    expect(host404.error).toContain("404");
    const connectsAfter404 = fixture404.stats().hostConnects;
    await Bun.sleep(100);
    expect(fixture404.stats().hostConnects).toBe(connectsAfter404);
  } finally {
    host404?.close();
    await fixture404.close();
  }

  const fixtureClosed = coordinatorFixture();
  let hostClosed: Coordinator | undefined;
  try {
    hostClosed = await Coordinator.create({
      base: fixtureClosed.base,
      onPeer: () => {},
      iceServers: [],
      timing: { reconnectBackoffMs: [20, 40], reconnectWindowMs: 1_000 },
    });
    fixtureClosed.sendRoomClosed();
    for (let i = 0; i < 40 && hostClosed.online; i++) await Bun.sleep(15);
    expect(hostClosed.online).toBe(false);
    expect(hostClosed.error).toContain("房间协调已中断");
    const connectsAfterClose = fixtureClosed.stats().hostConnects;
    await Bun.sleep(100);
    expect(fixtureClosed.stats().hostConnects).toBe(connectsAfterClose);
  } finally {
    hostClosed?.close();
    await fixtureClosed.close();
  }

  const fixtureExpired = coordinatorFixture();
  let hostExpired: Coordinator | undefined;
  try {
    hostExpired = await Coordinator.create({
      base: fixtureExpired.base,
      onPeer: () => {},
      iceServers: [],
      timing: { reconnectBackoffMs: [25, 40], reconnectWindowMs: 80 },
    });
    fixtureExpired.disconnect();
    for (
      let i = 0;
      i < 40 && hostExpired.error !== "协调连接已断开，现有直连仍可继续；新玩家需要重新开放房间";
      i++
    )
      await Bun.sleep(15);
    expect(hostExpired.online).toBe(false);
    expect(hostExpired.error).toBe("协调连接已断开，现有直连仍可继续；新玩家需要重新开放房间");
  } finally {
    hostExpired?.close();
    await fixtureExpired.close();
  }
}, 10_000);

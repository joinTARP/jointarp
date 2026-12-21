import { mock, test } from "bun:test";
import { strict as assert } from "node:assert";

import type { GameSession } from "@jointarp/core/shared/session";
import type { Character } from "@jointarp/module/character";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToReadableStream } from "react-dom/server";

import { TooltipProvider } from "../../components/ui/tooltip";

interface PartyMemberItem {
  id: string;
  nickname: string;
  relay: boolean;
  online: boolean;
}

interface CompanionState {
  data?: {
    members: PartyMemberItem[];
    seats: Array<{
      id: string;
      companion: { id: string; characterId: string } | null;
      reservedCharacterId: string | null;
    }>;
    characters: Array<{
      id: string;
      card?: Character;
    }>;
  };
  isPending: boolean;
  error: Error | null;
  refetch: () => Promise<void>;
}

let partyState: CompanionState = {
  data: { members: [], seats: [], characters: [] },
  isPending: false,
  error: null,
  refetch: async () => undefined,
};

mock.module("../../desktop-rpc", () => ({
  desktopRpc: {
    sessions: {
      companion: {
        relay: async () => undefined,
        reclaim: async () => undefined,
      },
    },
    lan: {
      removeMember: async () => undefined,
    },
  },
}));
mock.module("./use-room-companions", () => ({
  useRoomCompanions: () => partyState,
}));

const { GameParty } = await import("./GameParty");

async function render(value: ReactNode) {
  const client = new QueryClient();
  const stream = await renderToReadableStream(
    <QueryClientProvider client={client}>
      <TooltipProvider>{value}</TooltipProvider>
    </QueryClientProvider>,
  );
  await stream.allReady;
  return (await new Response(stream).text()).replace(/<!--.*?-->/g, "");
}

const session = {
  pages: [],
  documentTypes: [],
  documents: [],
} as unknown as GameSession;

function makeCharacter(overrides: Partial<Character> & Pick<Character, "id" | "name">): Character {
  return {
    typeId: "角色",
    playerId: null,
    sourcePath: null,
    version: 1,
    description: "",
    body: "",
    values: {},
    ...overrides,
  };
}

test("房主视角展示身份徽标、AI 队友标签、在线/离线状态圆点，且离线不置灰操作菜单按钮", async () => {
  const hostChar = makeCharacter({ id: "char-host", name: "艾琳", playerId: "p-host" });
  const guestChar = makeCharacter({ id: "char-guest", name: "凯尔", playerId: "p-guest" });
  const aiChar = makeCharacter({ id: "char-ai", name: "莉娜", playerId: null });

  partyState = {
    data: {
      members: [
        { id: "p-host", nickname: "小明", relay: false, online: true },
        { id: "p-guest", nickname: "小红", relay: false, online: false },
        { id: "p-unbound", nickname: "小蓝", relay: false, online: false },
      ],
      seats: [
        {
          id: "seat-ai",
          companion: { id: "seat-ai", characterId: "char-ai" },
          reservedCharacterId: null,
        },
      ],
      characters: [{ id: "char-ai", card: aiChar }],
    },
    isPending: false,
    error: null,
    refetch: async () => undefined,
  };

  const html = await render(
    <GameParty
      roomId="room-1"
      session={session}
      characters={[hostChar, guestChar]}
      player={{ id: "p-host", nickname: "小明" }}
      isHost
    />,
  );

  // 身份标签：房主本人标“我 · 房主”，AI 队友标“AI 队友”
  assert.ok(html.includes("我 · 房主"));
  assert.ok(html.includes("AI 队友"));

  // 在线/离线状态圆点均带有 aria-hidden="true"
  assert.ok(html.includes("bg-emerald-500"));
  assert.ok(html.includes("bg-muted-foreground/40"));
  assert.ok(html.includes("在线"));
  assert.ok(html.includes("离线"));

  // 离线成员的 <li> 本身不应带 opacity-50 / opacity-55 / grayscale
  assert.ok(!/<li[^>]*class="[^"]*(?:opacity-50|opacity-55|grayscale)/.test(html));
  // 离线成员头像与名称区域应用了 opacity-55 grayscale
  assert.ok(html.includes("opacity-55 grayscale"));
  // 管理成员操作按钮存在于离线成员控制栏中
  assert.ok(html.includes('aria-label="管理成员“小红”"'));
  assert.ok(html.includes('aria-label="管理成员“小蓝”"'));

  // 未选角色成员头像具备 shrink-0、text-muted-foreground 和 aria-hidden="true"
  assert.ok(
    /<span[^>]*aria-hidden="true"[^>]*class="[^"]*text-muted-foreground[^"]*size-9[^"]*shrink-0[^"]*rounded-full"/.test(
      html,
    ),
  );
});

test("非房主本人标“我”，AI 接力时“接回角色”使用统一 Button 组件", async () => {
  const guestChar = makeCharacter({ id: "char-guest", name: "凯尔", playerId: "p-guest" });

  partyState = {
    data: {
      members: [{ id: "p-guest", nickname: "小红", relay: true, online: true }],
      seats: [],
      characters: [],
    },
    isPending: false,
    error: null,
    refetch: async () => undefined,
  };

  const html = await render(
    <GameParty
      roomId="room-1"
      session={session}
      characters={[guestChar]}
      player={{ id: "p-guest", nickname: "小红" }}
      isHost={false}
    />,
  );

  assert.ok(html.includes(">我<"));
  assert.ok(!html.includes("我 · 房主"));
  assert.ok(html.includes("在线 · AI 接力中"));
  // 接回角色按钮使用统一的 Button（带 data-slot="button"、type="button" 与 outline 变体样式）
  assert.ok(
    /<button[^>]*type="button"[^>]*data-slot="button"[^>]*class="[^"]*border-input[^"]*h-6[^"]*"[^>]*>接回角色<\/button>/.test(
      html,
    ),
  );
});

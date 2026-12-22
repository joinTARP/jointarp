import type { GameSession } from "@jointarp/core/shared/session";
import type { Character } from "@jointarp/module/character";
import { useRef } from "react";

import {
  Dialog,
  DialogContent,
  DialogTitle,
  useRetainedDialogValue,
} from "../../components/ui/dialog";
import { ScrollAreaPane } from "../../components/ui/scroll-area";
import { CharacterSummary } from "./CharacterSummary";

/** 从角色头像打开与游戏侧栏一致的角色面板。 */
export function CharacterCardDialog({
  character,
  session,
  open,
  onOpenChange,
}: {
  character?: Character;
  session: GameSession;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const popupRef = useRef<HTMLDivElement>(null);
  const dialogOpen = open && Boolean(character);
  const [activeCharacter, clearCharacter] = useRetainedDialogValue(character, dialogOpen);
  const type = session.documentTypes.find((item) => item.id === activeCharacter?.typeId);

  return (
    <Dialog
      open={dialogOpen}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (!next) clearCharacter();
      }}
    >
      <DialogContent
        ref={popupRef}
        initialFocus={popupRef}
        finalFocus={false}
        className="bg-sidebar text-sidebar-foreground flex max-h-[88dvh] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-[360px]"
      >
        <DialogTitle className="sr-only">{activeCharacter?.name ?? "角色卡"}</DialogTitle>
        <ScrollAreaPane className="min-h-0 flex-1" viewportClassName="overscroll-contain p-5 pt-12">
          {activeCharacter ? (
            <CharacterSummary
              character={activeCharacter}
              documentType={type}
              session={session}
              compact
            />
          ) : null}
        </ScrollAreaPane>
      </DialogContent>
    </Dialog>
  );
}

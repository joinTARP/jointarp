import { parseDice } from "@jointarp/core/shared/dice";
import type { ChatMessage, Player } from "@jointarp/core/shared/game";
import { Dices } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { withCleanup } from "../../with-cleanup";
import { primeDiceAudio } from "./dice-physics";
import { DiceTray, type DiceTrayPhase } from "./DiceTray";
import { errorMessage, type GameClient } from "./game-client";

type DiceMessage = Extract<ChatMessage, { kind: "dice" }>;

export const DiceCard = memo(function DiceCard({
  message,
  player,
  client,
}: {
  message: DiceMessage;
  player: Player | null;
  client: GameClient;
}) {
  const dice = message.dice;
  const reduced = useReducedMotion();
  const [remaining, setRemaining] = useState(() =>
    Math.max(0, Math.ceil((dice.deadline - Date.now()) / 1000)),
  );
  const [countdownBase, setCountdownBase] = useState(() => ({
    deadline: dice.deadline,
    totalSeconds: Math.max(30, remaining),
  }));
  const [busy, setBusy] = useState(false);
  const [rolled, setRolled] = useState(false);
  const [error, setError] = useState("");
  const [animating, setAnimating] = useState(false);
  const animated = useRef(false);
  const onSettled = useCallback(() => setAnimating(false), []);
  const pending = message.status === "running";
  const failed = message.status === "failed";
  const canRoll = pending && player?.id === dice.targetPlayerId;
  const totalSeconds =
    countdownBase.deadline === dice.deadline
      ? Math.max(countdownBase.totalSeconds, remaining)
      : Math.max(30, remaining);
  const progress = totalSeconds > 0 ? Math.min(1, Math.max(0, remaining / totalSeconds)) : 0;
  const { count, sides, modifier } = parseDice(dice.expression);
  const phase: DiceTrayPhase = pending
    ? busy || rolled || remaining === 0
      ? "shaking"
      : "waiting"
    : animating
      ? "throwing"
      : "settled";
  const canInteractTray = canRoll && !busy && !rolled && remaining > 0;

  useEffect(() => {
    if (!pending) return;
    const syncRemaining = () => {
      const next = Math.max(0, Math.ceil((dice.deadline - Date.now()) / 1000));
      setRemaining((current) => (current === next ? current : next));
      return next;
    };
    const initial = syncRemaining();
    setCountdownBase((prev) => {
      const base = Math.max(30, initial);
      if (prev.deadline === dice.deadline) {
        return base > prev.totalSeconds ? { deadline: dice.deadline, totalSeconds: base } : prev;
      }
      return { deadline: dice.deadline, totalSeconds: base };
    });
    const timer = setInterval(syncRemaining, 250);
    return () => clearInterval(timer);
  }, [pending, dice.deadline]);

  useLayoutEffect(() => {
    if (pending || failed || !dice.resolvedAt || animated.current) return;
    animated.current = true;
    if (reduced || Date.now() - dice.resolvedAt > 5000) return;
    setAnimating(true);
  }, [pending, failed, dice.resolvedAt, reduced]);

  const roll = useCallback(async () => {
    if (busy || !canRoll) return;
    primeDiceAudio();
    setBusy(true);
    setError("");
    return withCleanup(
      async () => {
        try {
          await client.dice.roll({ roomId: message.roomId, messageId: message.id });
          setRolled(true);
        } catch (reason) {
          setError(errorMessage(reason));
        }
      },
      () => {
        setBusy(false);
      },
    );
  }, [busy, canRoll, client, message.id, message.roomId]);
  const handleTriggerRoll = useCallback(() => {
    void roll();
  }, [roll]);

  const resolvedLabel =
    dice.resolvedBy === "timeout"
      ? "超时自动掷骰"
      : dice.resolvedBy === "click"
        ? `${dice.targetNickname} 掷出`
        : "系统掷出";

  const breakdown =
    dice.rolls && dice.rolls.length > 0
      ? sides === 100 && dice.rolls.length === 1 && !modifier
        ? `${Math.floor((dice.rolls[0]! % 100) / 10)}0 + ${dice.rolls[0]! % 10} = ${dice.total}`
        : dice.rolls.length === 1 && !modifier
          ? `${dice.expression} = ${dice.total}`
          : `${dice.rolls.join(" + ")}${modifier ? ` ${modifier > 0 ? "+" : "−"} ${Math.abs(modifier)}` : ""} = ${dice.total}`
      : "";

  const statusText = failed
    ? "掷骰失败"
    : pending
      ? `等待${canRoll ? "你" : (dice.targetNickname ?? "玩家")}掷骰`
      : animating
        ? "骰子落定中…"
        : "掷骰结果";

  const detailText = failed
    ? message.error || "本次掷骰已终止，未产生结果。"
    : pending
      ? remaining > 0
        ? `${remaining} 秒后自动掷骰`
        : "正在结算…"
      : animating
        ? dice.expression
        : breakdown;

  return (
    <article
      className="border-border/80 bg-card mx-4 my-4 max-w-lg overflow-hidden rounded-2xl border shadow-[0_1px_2px_rgba(0,0,0,0.04),0_8px_24px_-14px_rgba(0,0,0,0.12)] sm:mr-6 sm:ml-20 dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.04),0_12px_28px_-16px_rgba(0,0,0,0.65)]"
      aria-label="掷骰"
    >
      {/* 顶栏：图标徽章 + 检定事由/发起人 + 公式胶囊 */}
      <header className="flex items-center gap-2.5 px-4 pt-3.5 pb-2.5">
        <span
          className={`flex size-7 shrink-0 items-center justify-center rounded-lg border ${
            failed
              ? "border-destructive/30 bg-destructive/10 text-destructive"
              : "border-border/70 bg-muted/70 text-foreground/80"
          }`}
          aria-hidden="true"
        >
          <Dices className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          {dice.reason ? (
            <>
              <p className="text-foreground truncate text-sm leading-5 font-semibold tracking-tight">
                {dice.reason}
              </p>
              <p className="text-muted-foreground truncate text-[11px] leading-4">
                {message.nickname} 发起掷骰
              </p>
            </>
          ) : (
            <p className="text-foreground truncate text-sm leading-5 font-medium">
              {message.nickname} 发起掷骰
            </p>
          )}
        </div>
        <span className="border-border/70 bg-muted/60 text-foreground/85 shrink-0 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium">
          {dice.expression}
        </span>
      </header>

      {/* 中段骰盘：固定高度舞台 + 贴底不占高的极细倒计时线 */}
      {!failed ? (
        <div className="px-3 pb-3">
          <div className="border-border/55 relative flex overflow-hidden rounded-xl border bg-[radial-gradient(ellipse_at_50%_38%,rgba(255,255,255,0.65),rgba(0,0,0,0.045))] dark:bg-[radial-gradient(ellipse_at_50%_35%,rgba(255,255,255,0.045),rgba(0,0,0,0.34))]">
            <DiceTray
              sides={sides}
              count={count}
              values={dice.rolls}
              phase={phase}
              interactive={canInteractTray}
              onTriggerRoll={handleTriggerRoll}
              onSettled={onSettled}
            />
            {canInteractTray ? (
              <span className="text-muted-foreground/75 pointer-events-none absolute right-2.5 bottom-2 text-[10px] tracking-wide">
                点击盘面掷骰
              </span>
            ) : null}
            {/* 贴在骰盘底边内侧，绝不改变卡片高度 */}
            {pending ? (
              <div
                className="bg-foreground/10 pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden"
                aria-hidden="true"
              >
                <motion.div
                  className="bg-primary/65 h-full origin-left"
                  animate={{ scaleX: progress }}
                  transition={{ duration: reduced ? 0 : 0.3, ease: "linear" }}
                />
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 底栏：严格两行定高 + 固定高度右侧结果/操作槽，阶段切换零高度抖动 */}
      <footer className="border-border/55 bg-muted/25 flex min-h-[3.75rem] items-center justify-between gap-4 border-t px-4 py-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 leading-5">
            <span
              className={`size-1.5 shrink-0 rounded-full ${
                failed
                  ? "bg-destructive"
                  : pending
                    ? "bg-primary/70 animate-pulse"
                    : animating
                      ? "bg-primary/50"
                      : "bg-foreground/75"
              }`}
              aria-hidden="true"
            />
            <p className="text-foreground shrink-0 text-xs font-medium">{statusText}</p>
            {!pending && !failed && !animating ? (
              <span className="text-muted-foreground/85 truncate text-[11px]">
                · {resolvedLabel}
              </span>
            ) : null}
          </div>
          <p
            title={detailText}
            className={`text-muted-foreground mt-0.5 truncate text-xs leading-5 ${
              !failed && !pending ? "font-mono tabular-nums" : ""
            }`}
          >
            {detailText}
          </p>
        </div>

        <div className="flex h-9 shrink-0 items-center justify-end">
          {phase === "settled" && !failed ? (
            <motion.span
              initial={reduced ? false : { opacity: 0, y: 3, scale: 0.86 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              transition={
                reduced ? { duration: 0 } : { type: "spring", stiffness: 480, damping: 26 }
              }
              className="text-foreground text-[1.65rem] leading-none font-bold tracking-tight tabular-nums"
            >
              {dice.total}
            </motion.span>
          ) : null}
          {canRoll ? (
            <Button
              size="sm"
              className="h-8 rounded-lg px-3.5 text-xs font-medium"
              disabled={busy || rolled || remaining === 0}
              onClick={() => void roll()}
            >
              {busy || rolled ? "掷骰中…" : "掷骰"}
            </Button>
          ) : null}
        </div>
      </footer>

      <span role="status" className="sr-only">
        {failed ? "掷骰失败" : !pending ? `掷骰结果 ${dice.total}` : "等待玩家掷骰"}
      </span>
      {error ? (
        <p
          role="alert"
          className="border-destructive/20 bg-destructive/5 text-destructive border-t px-4 py-2 text-xs"
        >
          {error}
        </p>
      ) : null}
    </article>
  );
});

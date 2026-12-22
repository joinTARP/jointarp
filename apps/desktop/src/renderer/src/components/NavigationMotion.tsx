import { cn } from "cn";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface IndicatorRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface NavigationMotionContextValue {
  register: (element: HTMLElement) => void;
  unregister: (element: HTMLElement) => void;
}

const NavigationMotionContext = createContext<NavigationMotionContextValue | null>(null);

const indicatorClassName =
  "bg-sidebar-accent ring-foreground/5 pointer-events-none absolute top-0 left-0 -z-10 rounded-lg opacity-0 ring-1 ring-inset will-change-transform data-[ready=true]:opacity-100 motion-safe:transition-[transform,width,height] motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none";

const fallbackHighlightClassName =
  "bg-sidebar-accent ring-foreground/5 pointer-events-none absolute inset-0 rounded-lg ring-1 ring-inset";

function measureRelative(target: HTMLElement, container: HTMLElement): IndicatorRect {
  let left = 0;
  let top = 0;
  let node: HTMLElement | null = target;
  while (node && node !== container) {
    left += node.offsetLeft;
    top += node.offsetTop;
    const offsetParent: HTMLElement | null =
      node.offsetParent instanceof HTMLElement ? node.offsetParent : null;
    if (offsetParent && offsetParent !== container) {
      left += offsetParent.clientLeft;
      top += offsetParent.clientTop;
    }
    node = offsetParent;
  }
  if (node === container) {
    return {
      left,
      top,
      width: target.offsetWidth,
      height: target.offsetHeight,
    };
  }
  const targetRect = target.getBoundingClientRect();
  const containerRect = container.getBoundingClientRect();
  return {
    left: targetRect.left - containerRect.left,
    top: targetRect.top - containerRect.top,
    width: targetRect.width,
    height: targetRect.height,
  };
}

function sameRect(a: IndicatorRect | null, b: IndicatorRect): boolean {
  return (
    a !== null &&
    Math.abs(a.left - b.left) < 0.5 &&
    Math.abs(a.top - b.top) < 0.5 &&
    Math.abs(a.width - b.width) < 0.5 &&
    Math.abs(a.height - b.height) < 0.5
  );
}

/** 每组菜单维护单一持久滑块，通过合成层位移切换选中项，并遵循系统减少动态效果设置。 */
export function NavigationMotion({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const activeTargetRef = useRef<HTMLElement | null>(null);
  const lastTargetRef = useRef<HTMLElement | null>(null);
  const lastRectRef = useRef<IndicatorRect | null>(null);
  const visibleRef = useRef(false);

  const hideIndicator = useCallback(() => {
    const indicator = indicatorRef.current;
    if (indicator) {
      indicator.style.transition = "none";
      indicator.dataset.ready = "false";
    }
    visibleRef.current = false;
    lastTargetRef.current = null;
    lastRectRef.current = null;
  }, []);

  const applyTarget = useCallback(
    (target: HTMLElement, animate: boolean) => {
      const container = containerRef.current;
      const indicator = indicatorRef.current;
      if (!container || !indicator) return;

      const rect = measureRelative(target, container);
      if (rect.width <= 0 || rect.height <= 0) {
        hideIndicator();
        return;
      }

      if (visibleRef.current && sameRect(lastRectRef.current, rect)) {
        lastTargetRef.current = target;
        return;
      }

      const shouldAnimate = animate && visibleRef.current;
      if (!shouldAnimate) {
        indicator.style.transition = "none";
      } else if (indicator.style.transition) {
        indicator.style.transition = "";
      }

      indicator.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
      indicator.style.width = `${rect.width}px`;
      indicator.style.height = `${rect.height}px`;
      indicator.dataset.ready = "true";

      if (!shouldAnimate) {
        // 先提交贴合帧，再恢复过渡规则，确保 WebKit 首次点击即可连续滑行。
        void indicator.offsetWidth;
        indicator.style.transition = "";
      }

      visibleRef.current = true;
      lastTargetRef.current = target;
      lastRectRef.current = rect;
    },
    [hideIndicator],
  );

  const register = useCallback(
    (element: HTMLElement) => {
      const previousTarget = lastTargetRef.current;
      activeTargetRef.current = element;
      const switchedTarget = previousTarget !== null && previousTarget !== element;
      applyTarget(element, switchedTarget);
    },
    [applyTarget],
  );

  const unregister = useCallback(
    (element: HTMLElement) => {
      if (activeTargetRef.current !== element) return;
      activeTargetRef.current = null;
      queueMicrotask(() => {
        if (activeTargetRef.current === null) {
          hideIndicator();
        }
      });
    },
    [hideIndicator],
  );

  // 搜索过滤或分组显隐导致同一激活项位移时，直接贴合，避免滑块滞后拖影。
  useIsomorphicLayoutEffect(() => {
    const active = activeTargetRef.current;
    if (active) {
      applyTarget(active, false);
    }
  });

  useIsomorphicLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const active = activeTargetRef.current;
      if (active) {
        applyTarget(active, false);
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [applyTarget]);

  const contextValue = useMemo(() => ({ register, unregister }), [register, unregister]);

  return (
    <NavigationMotionContext value={contextValue}>
      <div ref={containerRef} className={cn("relative isolate", className)}>
        <span ref={indicatorRef} aria-hidden="true" className={indicatorClassName} />
        {children}
      </div>
    </NavigationMotionContext>
  );
}

export function NavigationHighlight({ active }: { readonly active: boolean }) {
  const motion = useContext(NavigationMotionContext);
  const markerRef = useRef<HTMLSpanElement>(null);

  useIsomorphicLayoutEffect(() => {
    if (!motion || !active) return;
    const marker = markerRef.current;
    const target = marker?.parentElement ?? marker;
    if (!target) return;
    motion.register(target);
    return () => motion.unregister(target);
  }, [motion, active]);

  // 始终保留占位节点，避免切换激活态改变父按钮的 :first-child 结构导致内边距左右跳动。
  return (
    <span
      ref={markerRef}
      aria-hidden="true"
      className={
        !motion && active ? fallbackHighlightClassName : "pointer-events-none absolute inset-0"
      }
    />
  );
}

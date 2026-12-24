import { useLayoutEffect, useRef, useState } from "react";

/** 保持函数引用稳定，同时让事件处理读取最近一次渲染的闭包。 */
export function useStableCallback<Args extends readonly unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const callbackRef = useRef(callback);
  useLayoutEffect(() => {
    callbackRef.current = callback;
  }, [callback]);
  const [stable] = useState<(...args: Args) => Result>(
    () =>
      (...args: Args) =>
        callbackRef.current(...args),
  );
  return stable;
}

import { useBlocker } from "@tanstack/react-router";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";

type SaveResult = boolean | Promise<boolean>;
type Save = () => SaveResult;
const SaveContext = createContext<{
  register: (save: Save) => () => void;
  flush: () => Promise<boolean>;
  flushNow: () => SaveResult;
} | null>(null);

/** 在分类切换和路由退出前提交表单，保存失败则留在原位置。 */
export function AutosaveScope({
  children,
  active = true,
}: {
  children: ReactNode;
  active?: boolean;
}) {
  const saves = useRef(new Set<Save>());
  const register = useCallback((save: Save) => {
    saves.current.add(save);
    return () => {
      saves.current.delete(save);
    };
  }, []);
  const flushNow = useCallback((): SaveResult => {
    const pending: Promise<boolean>[] = [];
    for (const save of saves.current) {
      const result = save();
      if (result === false) return false;
      if (result !== true) pending.push(result);
    }
    if (pending.length === 0) return true;
    return Promise.all(pending).then((results) => results.every(Boolean));
  }, []);
  const flush = useCallback(async () => Boolean(await flushNow()), [flushNow]);
  useBlocker({
    disabled: !active,
    enableBeforeUnload: false,
    shouldBlockFn: async () => !(await flush()),
  });
  return <SaveContext value={{ register, flush, flushNow }}>{children}</SaveContext>;
}
export function useFlushSettings() {
  return useContext(SaveContext)?.flush ?? (async () => true);
}
export function useFlushSettingsNow() {
  return useContext(SaveContext)?.flushNow ?? (() => true);
}
export function useRegisterSave(save: Save) {
  const scope = useContext(SaveContext);
  const latest = useRef(save);
  useLayoutEffect(() => {
    latest.current = save;
  });
  useLayoutEffect(() => scope?.register(() => latest.current()), [scope?.register]);
}

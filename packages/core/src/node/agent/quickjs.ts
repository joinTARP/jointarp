type QuickJSCore = typeof import("quickjs-emscripten-core");
export type QuickJSHandle = import("quickjs-emscripten-core").QuickJSHandle;

let quickJSPromise:
  | Promise<{
      quickJS: Awaited<ReturnType<QuickJSCore["newQuickJSWASMModuleFromVariant"]>>;
      shouldInterruptAfterDeadline: QuickJSCore["shouldInterruptAfterDeadline"];
    }>
  | undefined;

/** 仅按需加载同步发布版 QuickJS WASM（491 KB），避免随安装包分发 debug/asyncify 变体。 */
export function loadQuickJS() {
  quickJSPromise ??= Promise.all([
    import("quickjs-emscripten-core"),
    import("@jitl/quickjs-wasmfile-release-sync"),
  ])
    .then(async ([core, variant]) => ({
      quickJS: await core.newQuickJSWASMModuleFromVariant(variant.default),
      shouldInterruptAfterDeadline: core.shouldInterruptAfterDeadline,
    }))
    .catch((error) => {
      quickJSPromise = undefined;
      throw error;
    });
  return quickJSPromise;
}

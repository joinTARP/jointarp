/** React Compiler 暂不支持组件内的 finally，异步操作仍需在提前返回和异常时执行清理。 */
export async function withCleanup<T>(work: () => Promise<T>, cleanup: () => void): Promise<T> {
  try {
    return await work();
  } finally {
    cleanup();
  }
}

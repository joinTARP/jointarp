/** 每个服务独立排队。失败交给调用方处理，后续操作仍按提交顺序执行。 */
export function createSerialQueue() {
  let tail = Promise.resolve();
  return function run<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

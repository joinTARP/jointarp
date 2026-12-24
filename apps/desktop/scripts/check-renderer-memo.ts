import { resolve } from "node:path";

import { transformSync } from "oxc-transform-react";
import { parseSync, Visitor } from "vite";

const root = resolve(import.meta.dirname, "../src/renderer");
const sources = new Bun.Glob("**/*.{ts,tsx,js,jsx,mts,mjs,cts,cjs}");

for await (const path of sources.scan({ cwd: root })) {
  const source = await Bun.file(resolve(root, path)).text();
  const { program } = parseSync(path, source);
  const adapter = program.body.find(
    (node) => node.type === "FunctionDeclaration" && node.id?.name === "useVirtualChatRows",
  );
  const result = transformSync(path, source, {
    jsx: { runtime: "automatic" },
    reactCompiler: { reportDiagnostics: true },
  });
  if (result.fatal) process.exitCode = 1;
  let reportedVirtualizer = false;
  for (const diagnostic of result.errors) {
    const message = diagnostic.codeframe ?? diagnostic.message;
    // 虚拟窗口按渲染读取快照。只允许这个适配 Hook 调用已知不兼容的库。
    const label = diagnostic.labels[0];
    if (
      path === "src/features/sessions/ChatMessageList.tsx" &&
      diagnostic.severity === "Warning" &&
      diagnostic.codeframe?.includes("react-compiler(IncompatibleLibrary)") &&
      label?.message?.includes("TanStack Virtual") &&
      !reportedVirtualizer &&
      adapter &&
      label.start >= Buffer.byteLength(source.slice(0, adapter.start)) &&
      label.end <= Buffer.byteLength(source.slice(0, adapter.end))
    ) {
      reportedVirtualizer = true;
      console.warn(message);
      continue;
    }
    console.error(path, message);
    process.exitCode = 1;
  }
  const report = (start: number) => {
    const line = source.slice(0, start).split("\n").length;
    console.error(`src/renderer/${path}:${line} 禁止手写 useMemo，请交给 React Compiler 优化。`);
    process.exitCode = 1;
  };
  new Visitor({
    ExpressionStatement(node) {
      if (
        node.expression.type === "Literal" &&
        (node.expression.value === "use no memo" || node.expression.value === "use no forget")
      ) {
        console.error(path, "禁止通过指令跳过 React Compiler 检查");
        process.exitCode = 1;
      }
    },
    ImportSpecifier(node) {
      if (node.imported.type === "Literal" && node.imported.value === "useMemo") report(node.start);
    },
    Identifier(node) {
      if (node.name === "useMemo") report(node.start);
    },
    MemberExpression(node) {
      if (node.computed && node.property.type === "Literal" && node.property.value === "useMemo")
        report(node.start);
    },
    Property(node) {
      if (node.key.type === "Literal" && node.key.value === "useMemo") report(node.start);
    },
  }).visit(program);
}

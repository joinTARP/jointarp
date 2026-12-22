import type { ModulePageDocument } from "@shared/desktop-api";
import { TriangleAlert } from "lucide-react";
import { Suspense } from "react";

import { PageToolbarHeader } from "../../components/StickyPageToolbar";
import { DocumentMarkdown, documentMarkdownPlugins } from "./document-markdown";
import { documentMarkdownComponents } from "./DocumentReferences";

export function ModuleReading({ page }: { readonly page: ModulePageDocument }) {
  const body = page.body ?? "";
  return (
    <>
      <PageToolbarHeader widthClassName="max-w-5xl" title={page.title} resetKey={page.path} />
      <div className="mx-auto w-full max-w-5xl px-9">
        {page.error ? (
          <div
            className="border-destructive/30 bg-destructive/5 mt-10 flex gap-3 rounded-xl border p-4 text-sm"
            role="alert"
          >
            <TriangleAlert className="text-destructive mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>
              {page.path}：{page.error}
            </span>
          </div>
        ) : (
          <div className="prose prose-sm prose-zinc dark:prose-invert mt-8 max-w-none font-sans">
            <Suspense fallback={body ? <p className="whitespace-pre-wrap">{body}</p> : null}>
              <DocumentMarkdown
                skipHtml
                components={documentMarkdownComponents}
                remarkPlugins={documentMarkdownPlugins}
              >
                {body}
              </DocumentMarkdown>
            </Suspense>
          </div>
        )}
      </div>
    </>
  );
}

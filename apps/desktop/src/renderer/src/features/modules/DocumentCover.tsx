import { imageAspectRatio, type ImageAspect } from "@jointarp/module/image-aspect-ratio";
import { cn } from "cn";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { ImagePreview } from "../../components/ImagePreview";
import { LoadingIndicator } from "../../components/ui/loading-indicator";
import { useDocumentImage } from "./document-image";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

interface DocumentCoverProps {
  readonly src?: string;
  readonly path?: string;
  readonly scope?: string;
  readonly title: string;
  readonly className?: string;
  readonly imageAspect?: ImageAspect;
  readonly preview?: boolean;
}

export function DocumentCover({
  src: image,
  path,
  scope,
  title,
  className,
  imageAspect,
  preview = false,
}: DocumentCoverProps) {
  const src = useDocumentImage(path, image, scope);
  const imgRef = useRef<HTMLImageElement>(null);
  const [result, setResult] = useState<{ src: string | undefined; status: "loaded" | "failed" }>();
  const [showPending, setShowPending] = useState(false);
  const status = result?.src === src ? result?.status : undefined;
  const showImage = Boolean(src) && status !== "failed";

  useIsomorphicLayoutEffect(() => {
    const element = imgRef.current;
    if (!src || !element) return;
    if (element.complete && element.naturalWidth > 0) {
      setResult((current) =>
        current?.src === src && current.status === "loaded" ? current : { src, status: "loaded" },
      );
    }
  }, [src]);

  useEffect(() => {
    setShowPending(false);
    if (!showImage || status === "loaded") return;
    const timer = window.setTimeout(() => setShowPending(true), 250);
    return () => window.clearTimeout(timer);
  }, [src, showImage, status]);

  const content = (
    <img
      ref={imgRef}
      className="size-full object-contain"
      src={src}
      alt={title}
      draggable={false}
      onLoad={() => setResult({ src, status: "loaded" })}
      onError={() => setResult({ src, status: "failed" })}
    />
  );
  return (
    <div
      className={cn("bg-muted relative overflow-hidden", className)}
      style={imageAspect ? { aspectRatio: imageAspectRatio(imageAspect) } : undefined}
    >
      {showImage && status !== "loaded" && showPending ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <LoadingIndicator label="正在加载图片…" />
        </div>
      ) : null}
      {showImage ? (
        <div className={imageAspect ? "absolute inset-0" : "size-full"}>
          {preview && src ? (
            <ImagePreview src={src} alt={title} className="size-full">
              {content}
            </ImagePreview>
          ) : (
            content
          )}
        </div>
      ) : (
        <div
          className="from-foreground/12 to-foreground/5 absolute inset-0 bg-gradient-to-br via-transparent"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

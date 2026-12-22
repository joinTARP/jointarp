export type ImageAspect = "square" | "portrait" | "landscape" | `${number}:${number}`;

/** 用于 CSS aspect-ratio；自定义值已经由布局 Schema 验证。 */
export function imageAspectRatio(aspect: ImageAspect): string {
  if (aspect === "square") return "1 / 1";
  if (aspect === "portrait") return "4 / 5";
  if (aspect === "landscape") return "3 / 2";
  return aspect.replace(":", " / ");
}

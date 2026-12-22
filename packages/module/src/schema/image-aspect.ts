import { z } from "zod";

import { imageAspectRatio, type ImageAspect } from "./image-aspect-ratio";

export { imageAspectRatio, type ImageAspect };

/** 图片展示框支持预设比例，也可用正整数宽:高指定设计比例。 */
export const imageAspectSchema = z.union([
  z.enum(["square", "portrait", "landscape"]),
  z
    .string()
    .trim()
    .regex(/^[1-9]\d{0,3}:[1-9]\d{0,3}$/, "图片比例应为预设名称或宽:高，宽高须为 1–9999 的整数")
    .transform((value) => value as `${number}:${number}`),
]);

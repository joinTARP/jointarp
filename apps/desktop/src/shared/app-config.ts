import { z } from "zod";

import { appThemes, appThemeStorageKey, defaultAppTheme, type AppTheme } from "./app-theme";

export { appThemes, appThemeStorageKey, defaultAppTheme, type AppTheme };

/** 公开的应用配置；保存在 ~/.tarp/settings.json 的 app 分组，不包含凭据。 */
export const appConfigSchema = z
  .object({
    theme: z.enum(appThemes).optional(),
    fontSize: z.enum(["small", "normal", "large"]).optional(),
    streamingOutput: z.boolean().optional(),
    modulesPath: z.string().min(1).optional(),
  })
  .strict();

export type AppConfig = z.infer<typeof appConfigSchema>;

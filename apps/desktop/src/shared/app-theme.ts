export const appThemes = ["system", "light", "dark"] as const;
export type AppTheme = (typeof appThemes)[number];
export const appThemeStorageKey = "tarp:theme:experimental";
export const defaultAppTheme: AppTheme = "dark";

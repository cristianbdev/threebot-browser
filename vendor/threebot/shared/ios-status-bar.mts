// iOS Home Screen web apps read `apple-mobile-web-app-status-bar-style` from the page head.
// `black-translucent` lets the page draw behind the status bar, which a theme needs to cover
// the top edge of the screen.
export const IOS_STATUS_BAR_STYLES = ["default", "black", "black-translucent"] as const;
export type IosStatusBarStyle = (typeof IOS_STATUS_BAR_STYLES)[number];
export const DEFAULT_IOS_STATUS_BAR_STYLE: IosStatusBarStyle = "default";

export function isIosStatusBarStyle(value: unknown): value is IosStatusBarStyle {
  return typeof value === "string" && (IOS_STATUS_BAR_STYLES as readonly string[]).includes(value);
}

export function normalizeIosStatusBarStyle(value: unknown): IosStatusBarStyle {
  return isIosStatusBarStyle(value) ? value : DEFAULT_IOS_STATUS_BAR_STYLE;
}

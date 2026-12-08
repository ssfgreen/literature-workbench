import { useSyncExternalStore } from "react";
import { getViewerConfig, subscribeViewerConfig, type ViewerConfig } from "./viewerConfig";

export function useViewerConfig(): ViewerConfig {
  return useSyncExternalStore(subscribeViewerConfig, getViewerConfig, getViewerConfig);
}

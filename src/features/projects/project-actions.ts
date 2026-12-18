import { useEffect } from "react";

export type ProjectAction = "new" | "open" | "recent";

export function useNativeFileMenu(onAction: (action: ProjectAction) => void) {
  useEffect(() => {
    const handle = (event: Event) => {
      const action: unknown = (event as CustomEvent).detail;
      if (action === "new" || action === "open" || action === "recent") onAction(action);
    };
    window.addEventListener("open-template-project", handle);
    return () => window.removeEventListener("open-template-project", handle);
  }, [onAction]);
}

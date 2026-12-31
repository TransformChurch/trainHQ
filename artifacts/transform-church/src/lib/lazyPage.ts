import { lazy, type ComponentType } from "react";

// React.lazy for a page, plus recovery after a deploy: a tab left open on the
// old version asks for page files that no longer exist, so reload once to pick
// up the new version. If it still fails right after a reload, show the error.
const RELOADED_AT_KEY = "page_file_reload_at";
const RETRY_WINDOW_MS = 30_000;

export function lazyPage(load: () => Promise<{ default: ComponentType<any> }>) {
  return lazy(async () => {
    try {
      return await load();
    } catch (error) {
      let last = 0;
      try { last = Number(sessionStorage.getItem(RELOADED_AT_KEY)) || 0; } catch { /* storage blocked */ }
      if (Date.now() - last < RETRY_WINDOW_MS) throw error;
      try { sessionStorage.setItem(RELOADED_AT_KEY, String(Date.now())); } catch { throw error; }
      window.location.reload();
      return await new Promise<never>(() => undefined);
    }
  });
}

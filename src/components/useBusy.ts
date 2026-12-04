import { useState } from "react";

/** Runs one action at a time for a block of buttons: busy while it runs, and what went wrong is said. */
export function useBusy(
  notify: (message: string) => void,
): [boolean, (work: () => Promise<unknown>) => Promise<void>] {
  const [busy, setBusy] = useState(false);
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return [busy, act];
}

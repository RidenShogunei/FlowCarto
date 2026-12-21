import { setTimeout as wait } from "node:timers/promises";
import { EmptyCliReply } from "./codexCli";
import { ModelDeadlineError } from "./modelDeadline";

// Recreate the whole connection. Its original deadline signal may already be
// aborted. Never retry trust, login, quota, permissions or invalid settings.
export async function reviewRetry<T>(
  signal: AbortSignal,
  request: () => Promise<T>,
  notify?: (attempt: number) => void,
  delay = 900,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await request();
    } catch (error) {
      signal.throwIfAborted();
      if (
        attempt >= 2 ||
        !(
          error instanceof EmptyCliReply ||
          (error instanceof ModelDeadlineError && (error.kind === "idle" || error.kind === "first-output"))
        )
      )
        throw error;
      notify?.(attempt + 1);
      await wait(delay * (attempt + 1), undefined, { signal });
    }
  }
}

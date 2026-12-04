/**
 * Fetching a branch that something else is fetching at the same moment.
 *
 * Git reads where the branch stands here, downloads, then moves it. When another fetch
 * (MemCode's own from another part of the app, or an editor's) moved it in between, Git
 * refuses: "cannot lock ref … is at X but expected Y". Asked again there is nothing left
 * to move, and the fetch goes through.
 */

const tries = 3;
const pauseMs = 120;
const lostTheRace = /cannot lock ref|unable to update local ref/i;

/** Runs a fetch, and again when it lost the race for a branch. Any other failure is thrown at once. */
export async function refetchIfRaced<T>(fetch: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fetch();
    } catch (error) {
      if (attempt === tries || !lostTheRace.test(saidBy(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, pauseMs * attempt));
    }
  }
}

function saidBy(error: unknown): string {
  const failure = error as { stderr?: unknown; message?: unknown };
  return [failure.stderr, failure.message]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
}

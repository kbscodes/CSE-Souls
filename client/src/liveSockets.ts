/**
 * Every open game connection in this page, so logging out can close them before it asks the server to end the
 * session (SPEC2.md section 11). Kept tiny and free of game code, so the site's own bundle can import it.
 */

type Closer = () => void;

const closers = new Set<Closer>();

/** A connection adds a way to close itself for good (no reconnecting). Returns the function that removes it. */
export function registerLiveSocket(close: Closer): () => void {
  closers.add(close);
  return () => {
    closers.delete(close);
  };
}

/** Closes every game connection in this page, for good. Safe to call with none open, and more than once. */
export function closeLiveSockets(): void {
  for (const close of [...closers]) {
    closers.delete(close);
    try {
      close();
    } catch {
      // A connection that is already gone has nothing left to close.
    }
  }
}

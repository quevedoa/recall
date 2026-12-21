/** Merge the editor's entire draft with a server copy that only grew at the end. */
export function mergeNoteBody(base: string, local: string, server: string): string | null {
  if (local === base || local === server) return server;
  if (!server.startsWith(base)) return null;
  return local + server.slice(base.length);
}

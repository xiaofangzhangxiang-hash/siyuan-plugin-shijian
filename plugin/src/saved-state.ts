import type { Message } from './types.ts';
export type SavedState = 'present' | 'missing' | 'unknown';
// Local view only: never change the server receipt or re-import deleted notes.
export async function savedStates(messages: Message[], exists: (id: string) => Promise<boolean>) {
  const ids = [
    ...new Set(
      messages.filter((m) => m.status === 'saved' && m.receipt).map((m) => m.receipt!.recordId),
    ),
  ];
  const out: Record<string, SavedState> = {};
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, ids.length) }, async () => {
      while (cursor < ids.length) {
        const id = ids[cursor++]!;
        try {
          out[id] = (await exists(id)) ? 'present' : 'missing';
        } catch {
          out[id] = 'unknown';
        }
      }
    }),
  );
  return out;
}

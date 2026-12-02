/**
 * Which terminal becomes the selected one when the selected terminal closes.
 *
 * The list the manager keeps spans every project, so "the first session" is usually another
 * project's: taking it drags the strip and the sidebar to that project. The successor is the
 * neighbour of the closed row among the rows of the SAME owner (next one first, then the
 * previous one); only a closed row that was alone in its owner falls back to the first row.
 */
export interface CloseSuccessorRow {
  id: string;
  splitOf?: string | undefined;
}

export function pickCloseSuccessor(
  rows: readonly CloseSuccessorRow[],
  closingId: string,
  ownerOf: (id: string) => string | undefined,
  /** Rows that leave with the closing one (its splits, the workers it drives). */
  leavesWith: (id: string) => boolean = () => false,
): string {
  const bases = rows.filter((row) => !row.splitOf && row.id && !leavesWith(row.id));
  const owner = ownerOf(closingId);
  const at = bases.findIndex((row) => row.id === closingId);
  const sameOwner = (row: CloseSuccessorRow): boolean => row.id !== closingId && owner !== undefined && ownerOf(row.id) === owner;
  if (at >= 0) {
    const after = bases.slice(at + 1).find(sameOwner);
    if (after) return after.id;
    const before = bases.slice(0, at).reverse().find(sameOwner);
    if (before) return before.id;
  } else {
    const any = bases.find(sameOwner);
    if (any) return any.id;
  }
  return bases.find((row) => row.id !== closingId)?.id ?? '';
}

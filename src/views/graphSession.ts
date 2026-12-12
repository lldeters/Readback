// The graph panel's back and forward history (D14, ADR 017): the targets the panel showed, at most
// MAX_HISTORY of them, the way a browser keeps its history. Every Show command, CodeLens, Changes
// tree item and view switch opens an entry after the current one and drops the entries after it;
// Back and Forward move through them. vscode-free.
import { sameTarget, type GraphTarget } from './targets';

/** The most entries the history keeps; the oldest goes first. */
export const MAX_HISTORY = 50;

export interface HistoryState {
  /** The current entry's index, -1 while the history is empty. */
  readonly index: number;
  readonly length: number;
}

export class GraphSession {
  private entries: GraphTarget[] = [];
  private index = -1;

  constructor(
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly limit = MAX_HISTORY,
  ) {}

  /** The target the panel shows, if any. */
  get current(): GraphTarget | undefined {
    return this.entries[this.index];
  }

  get state(): HistoryState {
    return { index: this.index, length: this.entries.length };
  }

  /**
   * Opens a target after the current entry and drops the entries after it. A target equal to the
   * current entry replaces it (a second Show command on the same function adds no entry).
   */
  open(target: GraphTarget): void {
    const current = this.current;
    if (current !== undefined && sameTarget(current, target, this.platform)) {
      this.entries[this.index] = target;
      return;
    }
    this.entries = [...this.entries.slice(0, this.index + 1), target];
    if (this.entries.length > this.limit) {
      this.entries = this.entries.slice(this.entries.length - this.limit);
    }
    this.index = this.entries.length - 1;
  }

  /**
   * Replaces the current entry, for what its analysis found out: the symbol the engine focused,
   * which later requests name instead of the cursor position.
   */
  update(target: GraphTarget): void {
    if (this.index >= 0) {
      this.entries[this.index] = target;
    }
  }

  /** Moves one entry back; undefined, and no move, at the first entry. */
  back(): GraphTarget | undefined {
    if (this.index <= 0) {
      return undefined;
    }
    this.index -= 1;
    return this.current;
  }

  /** Moves one entry forward; undefined, and no move, at the last entry. */
  forward(): GraphTarget | undefined {
    if (this.index >= this.entries.length - 1) {
      return undefined;
    }
    this.index += 1;
    return this.current;
  }

  /** Forgets every entry, e.g. when the panel closes. */
  clear(): void {
    this.entries = [];
    this.index = -1;
  }
}

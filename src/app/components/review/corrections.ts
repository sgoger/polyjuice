import type { Highlight } from "../../../engine/highlight.ts";

/** Ce que l'utilisateur a changé pendant la relecture. */
export interface Corrections {
  /** Passages ajoutés. */
  highlights: Highlight[];
  /** Textes trouvés automatiquement, à laisser lisibles. */
  kept: string[];
  /** En-têtes des colonnes à masquer en entier (classeur). */
  columns: string[];
}

export const NO_CORRECTION: Corrections = { highlights: [], kept: [], columns: [] };

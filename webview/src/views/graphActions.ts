// What the nodes of a view can ask the page to do (WP21), passed down by context so that the node
// components React Flow renders stay plain functions of their data. A node rendered outside a view
// (tests, export) gets undefined and offers no action.
import { createContext, useContext } from 'react';

export interface GraphActions {
  /**
   * Expands a collapsed group, a class card or a summary box, or lists the names of an external
   * package (the user's collapse choice false).
   */
  readonly expand: (nodeId: string) => void;
  /** Collapses a group, or hides the names of an external package again (collapse choice true). */
  readonly collapse: (nodeId: string) => void;
}

export const GraphActionsContext = createContext<GraphActions | undefined>(undefined);

export function useGraphActions(): GraphActions | undefined {
  return useContext(GraphActionsContext);
}

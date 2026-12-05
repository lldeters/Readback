// What the view builders produce (WP20): the ELK input graph plus, for every box and edge in it, the
// model that the views render after the layout. The ELK graph carries only ids, sizes, ports and
// options; the models carry the document nodes and edges, the rows of class cards with their port
// ids (= React Flow handle ids, P1-059) and the shapes of control-flow nodes. Box sizes come from
// the injected measure function, so the same document gives the same ELK input on every page.
import type { ElkNode } from 'elkjs/lib/elk-api';
import type {
  FlowBranch,
  ImportCycle,
  ImportFlag,
  MethodGroup,
  Node,
  ViewKind,
} from '../../../../src/shared/generated/graph';
import type { RowContent } from '../cardContent';
import type { DerivedEdge } from '../derive';

/** The two ports of a class-card row: west for attribute accesses, east for calls and overrides. */
export interface RowPorts {
  readonly west: string;
  readonly east: string;
}

/**
 * The sections of a class card, in display order: class attributes, instance attributes,
 * inherited members, properties, then the method groups.
 */
export type CardSectionKind =
  'classAttributes' | 'instanceAttributes' | 'inherited' | 'properties' | 'methods';

export interface CardRow {
  /** Unique in the layout: the member's id, or for an inherited row the card id plus it. */
  readonly key: string;
  /** The member; for an inherited row, the member of the base class that defines it. */
  readonly node: Node;
  /** Nesting depth below the row's method: 0 for members, 1 for a function nested in a method. */
  readonly depth: number;
  /** For an inherited row: the id of the class along the MRO that defines the member. */
  readonly inheritedFrom?: string;
  /** For a collapsed method: the number of visible nodes it hides (its nested functions). */
  readonly collapsed?: number;
  /** For a collapsed method: the changed nodes among them (DerivedGraph.changedInside). */
  readonly changedInside?: number;
  /** What the row shows besides its geometry: text, note and badges (measured for the width). */
  readonly content: RowContent;
  /** Top edge of the row, relative to the card. */
  readonly y: number;
  readonly ports: RowPorts;
}

export interface CardSection {
  readonly kind: CardSectionKind;
  /** The method group of a methods section. */
  readonly group?: MethodGroup;
  /** Top edge of the section title, relative to the card. */
  readonly y: number;
  readonly rows: readonly CardRow[];
}

interface BoxBase {
  /** The ELK node id, which is the document node's id. */
  readonly id: string;
  readonly node: Node;
  readonly width: number;
  readonly height: number;
  /** The enclosing box of a nested layout (module graph with package boxes). */
  readonly parent?: string;
}

/** A class with its member rows (class anatomy). */
export interface ClassCardModel extends BoxBase {
  readonly type: 'classCard';
  /** ClassProps.bases and decorators as written; empty when absent. */
  readonly bases: readonly string[];
  readonly decorators: readonly string[];
  /** A class of another file that appears for the MRO only (ClassProps.context). */
  readonly context: boolean;
  /** Short notes on how the class changed (ChangeDetail), shown in its title line. */
  readonly notes: readonly string[];
  /** Empty for a collapsed card. */
  readonly sections: readonly CardSection[];
  /** For a collapsed card: the number of visible nodes it hides. */
  readonly collapsed?: number;
  /** For a collapsed card: the changed nodes among them (DerivedGraph.changedInside). */
  readonly changedInside?: number;
}

/** A function, method or any other single node drawn as one box. */
export interface FunctionBoxModel extends BoxBase {
  readonly type: 'function';
  /**
   * The call graph's unresolved targets: their localized reason, wrapped into lines below the
   * label (at most MAX_REASON_LINES; the last one ends in an ellipsis when the text goes on).
   */
  readonly reason?: readonly string[];
}

/** A collapsed group drawn as one box with the number of nodes it hides. */
export interface SummaryBoxModel extends BoxBase {
  readonly type: 'summary';
  readonly hidden: number;
  /** The changed nodes among them (DerivedGraph.changedInside). */
  readonly changedInside?: number;
}

/** decision: condition, match, case; terminal: entry, exit, return, raise, break, continue. */
export type FlowShape = 'decision' | 'loop' | 'terminal' | 'handler' | 'block';

/** A control-flow node. */
export interface FlowBoxModel extends BoxBase {
  readonly type: 'flow';
  readonly shape: FlowShape;
  /** What the box shows: the label, or for an exit its localized name (nodeText()). */
  readonly text: string;
  /** In a compared document: the localized note on the base lines deleted at this place. */
  readonly removed?: string;
}

/** A module, package or external package of the module graph. */
export interface ModuleBoxModel extends BoxBase {
  readonly type: 'module';
  /**
   * An external package with names behind its edges (ExternalProps.names): the box offers to show
   * them, and its title line has room for that toggle.
   */
  readonly expandable: boolean;
  /** An expanded external package: the names behind its edges, at most MAX_EXTERNAL_NAMES. */
  readonly names?: readonly string[];
  /** Names left out of `names` because of MAX_EXTERNAL_NAMES. */
  readonly moreNames?: number;
  /** A box that contains other boxes (the nested module graph). */
  readonly container: boolean;
}

export type BoxModel =
  ClassCardModel | FunctionBoxModel | SummaryBoxModel | FlowBoxModel | ModuleBoxModel;

export interface EdgeModel {
  /** The ELK and React Flow edge id: the derived edge's id. */
  readonly id: string;
  readonly edge: DerivedEdge;
  /** The boxes it connects: a class card for a row's edge, else the derived edge's ends. */
  readonly source: string;
  readonly target: string;
  /** Port ids of class-card rows, which the card renders as handle ids; absent at node level. */
  readonly sourceHandle?: string;
  readonly targetHandle?: string;
  /**
   * An edge from a row to itself (a recursive method). ELK routes a loop on one fixed port as a
   * point, so it stays out of the ELK graph and the view draws it at the handle.
   */
  readonly rowLoop: boolean;
  /**
   * Control flow: a back edge to a loop header (FlowEdgeProps.back). ELK gets it reversed, so that
   * the header lies above the body; toReactFlow turns the route around again.
   */
  readonly reversed?: boolean;
  /** Control flow: why the edge is taken (FlowEdgeProps), the label the view localizes. */
  readonly branch?: FlowBranch;
  /** Control flow: FlowEdgeProps.text, e.g. the exception type. */
  readonly text?: string;
  /** Control flow: an exception edge (FlowEdgeProps.exceptional). */
  readonly exceptional?: boolean;
  /**
   * Module graph: the import cycle the edge belongs to (ImportEdgeProps.cycle); for merged edges a
   * hard cycle before a soft one, else the first in document order.
   */
  readonly cycle?: ImportCycle;
  /**
   * Module graph: the flags every import behind the edge has (ImportEdgeProps.flags), in the
   * schema's order; for merged edges the flags they all share.
   */
  readonly importFlags?: readonly ImportFlag[];
}

export interface LayoutInput {
  readonly view: ViewKind;
  /** The ELK graph with the layout options of the view and its cost. */
  readonly graph: ElkNode;
  /** Every box of the ELK graph, parents before their children. */
  readonly boxes: readonly BoxModel[];
  /** Every edge between drawn boxes, the row loops included, in ELK input order. */
  readonly edges: readonly EdgeModel[];
  /**
   * Nodes of the derived graph that the builder does not draw: the control flow's exits that only
   * returns and raises reach. The live count, the legend and the search leave them out.
   */
  readonly omitted?: ReadonlySet<string>;
}

/**
 * Hands out ids that clash with no document id and no id handed out before: ELK resolves edge ends
 * by id among nodes and ports alike, and the schema does not restrict document ids.
 */
export class IdAllocator {
  private readonly taken: Set<string>;

  constructor(taken: Iterable<string>) {
    this.taken = new Set(taken);
  }

  /** The candidate, or the candidate with the lowest free suffix #2, #3, ... */
  take(candidate: string): string {
    let id = candidate;
    for (let suffix = 2; this.taken.has(id); suffix++) {
      id = `${candidate}#${String(suffix)}`;
    }
    this.taken.add(id);
    return id;
  }
}

/** Every id a derived graph uses: its document's nodes and edges and the derived edge ids. */
export function usedIds(nodes: readonly Node[], edges: readonly DerivedEdge[]): string[] {
  return [
    ...nodes.map((node) => node.id),
    ...edges.flatMap((edge) => [edge.id, ...edge.edges.map((original) => original.id)]),
  ];
}

/** The value clamped into [min, max] and rounded up to whole pixels. */
export function clampWidth(width: number, min: number, max: number): number {
  return Math.ceil(Math.min(max, Math.max(min, width)));
}

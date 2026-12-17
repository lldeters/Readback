/* eslint-disable */
// Generated from shared/graph-schema.json by scripts/gen-schema-types.mjs. Do not edit.

/**
 * Which visualization the document feeds.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ViewKind".
 */
export type ViewKind =
  | 'classAnatomy'
  | 'stateMatrix'
  | 'callGraph'
  | 'controlFlow'
  | 'moduleGraph'
  | 'queryAnatomy'
  | 'columnLineage'
  | 'tableLineage'
  | 'dbtModelGraph'
  | 'tableAccess';
/**
 * Python structure, SQL/dbt objects, control-flow elements, and placeholders for external or unresolvable targets.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "NodeKind".
 */
export type NodeKind =
  | 'package'
  | 'module'
  | 'class'
  | 'function'
  | 'method'
  | 'attribute'
  | 'property'
  | 'parameter'
  | 'variable'
  | 'statement'
  | 'query'
  | 'subquery'
  | 'cte'
  | 'table'
  | 'view'
  | 'column'
  | 'model'
  | 'source'
  | 'seed'
  | 'snapshot'
  | 'entry'
  | 'exit'
  | 'block'
  | 'condition'
  | 'loop'
  | 'try'
  | 'handler'
  | 'finally'
  | 'with'
  | 'match'
  | 'case'
  | 'return'
  | 'raise'
  | 'break'
  | 'continue'
  | 'external'
  | 'unresolved';
/**
 * The props of any node kind; the kind decides which one applies (NodePropsByKind).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "NodeProps".
 */
export type NodeProps =
  | PackageProps
  | ModuleProps
  | ClassProps
  | FunctionProps
  | AttributeProps
  | PropertyProps
  | NoProps
  | FlowNodeProps
  | ExternalProps
  | UnresolvedProps;
/**
 * R: the method reads the attribute; W: it writes or mutates it; RW: both.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "StateAccess".
 */
export type StateAccess = 'R' | 'W' | 'RW';
/**
 * Change relative to the diff base. Absent when no base was compared. A node is modified if and only if the position-free AST of its own part differs or, in the control flow, a statement of it moved between blocks that both versions have (ADR 016); formatting and comments never count. Edges are matched by id, those of the control flow by the counterparts of their ends: an edge of both versions is modified when its confidence, its props or the number of its evidence ranges differ, never because positions moved.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ChangeStatus".
 */
export type ChangeStatus = 'added' | 'modified' | 'deleted' | 'unchanged';
/**
 * As in inspect.Parameter: before '/', regular, *args, after '*' or *args, **kwargs.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ParameterKind".
 */
export type ParameterKind =
  'positionalOnly' | 'positionalOrKeyword' | 'varPositional' | 'keywordOnly' | 'varKeyword';
/**
 * dunder: __name__; private: a leading underscore otherwise, name-mangled __name included; public: everything else.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Visibility".
 */
export type Visibility = 'public' | 'private' | 'dunder';
/**
 * How a method binds its first parameter: instance (self), class (@classmethod, cls) or static (@staticmethod, none). Absent for plain functions.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "MethodKind".
 */
export type MethodKind = 'instance' | 'class' | 'static';
/**
 * The section of the class card. When several apply, abstract (@abstractmethod) beats static and class (@staticmethod, @classmethod; the outer decorator wins if both appear), and those beat the visibility groups dunder, private and public. methodKind and abstract keep what the group does not show.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "MethodGroup".
 */
export type MethodGroup = 'public' | 'private' | 'dunder' | 'static' | 'class' | 'abstract';
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "SideEffectCategory".
 */
export type SideEffectCategory =
  | 'output'
  | 'logging'
  | 'file'
  | 'network'
  | 'subprocess'
  | 'database'
  | 'write'
  | 'environment'
  | 'global-state'
  | 'argument-mutation';
/**
 * Confidence of a fact the analysis found, such as a side effect or an exception: certain or inferred, never unresolved.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "FactConfidence".
 */
export type FactConfidence = 'certain' | 'inferred';
/**
 * class: assigned a value in the class body (max_retries: int = 3), assigned through the receiver of a class method (cls.x = ...), or annotated ClassVar; instance: assigned through the receiver of an instance method (self.x = ...), or annotated without a value in the class body (a dataclass field, PEP 526).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "AttributeScope".
 */
export type AttributeScope = 'class' | 'instance';
/**
 * get: the getter; set: the setter; delete: the deleter.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "AccessorKind".
 */
export type AccessorKind = 'get' | 'set' | 'delete';
/**
 * stdlib: in sys.stdlib_module_names (builtins included); thirdParty: everything else outside the workspace.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ExternalGroup".
 */
export type ExternalGroup = 'stdlib' | 'thirdParty';
/**
 * Why a target could not be resolved; the UI localizes by code and args (UnresolvedArgsByCode) and falls back to Node.reason. dynamic-call: a call through getattr or a similar dynamic lookup. subscript-call: a call of a subscript result, such as handlers[kind](). local-value: a call of a local variable or parameter of unknown value. unknown-receiver-type: the type of the receiver of obj.method() is unknown. type-resolution-off: obj.method() needs type-aware resolution (hearback.engine.useJedi), which is off. type-resolution-skipped: type-aware resolution is on but did not examine the call, because Jedi's time budget ran out (jedi-budget-exceeded) or Jedi failed (jedi-unavailable). external-base: the lookup reached a base class outside the workspace. never-assigned: the attribute is never assigned in the class hierarchy. undefined-name: no scope, import or builtin defines the name, or the workspace module it is imported from does not define it. computed-import: the imported module name is computed at run time. module-not-found: no workspace file provides the imported module, e.g. a relative import of a missing file. module-unavailable: the workspace module that the lookup needs could not be read (file-too-large, file-unreadable) or parsed, so what it defines is unknown. computed-class: a base class or an exception class depends on a run-time value, e.g. class A(make_base()), raise make_error() or except self.retryable.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "UnresolvedReasonCode".
 */
export type UnresolvedReasonCode =
  | 'dynamic-call'
  | 'subscript-call'
  | 'local-value'
  | 'unknown-receiver-type'
  | 'type-resolution-off'
  | 'type-resolution-skipped'
  | 'external-base'
  | 'never-assigned'
  | 'undefined-name'
  | 'computed-import'
  | 'module-not-found'
  | 'module-unavailable'
  | 'computed-class';
/**
 * The args of any unresolved reason; the reason code decides which def applies (UnresolvedArgsByCode).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "UnresolvedArgs".
 */
export type UnresolvedArgs =
  | DynamicCallArgs
  | NoArgs
  | LocalValueArgs
  | ReceiverArgs
  | ExternalBaseArgs
  | NeverAssignedArgs
  | UndefinedNameArgs
  | ModuleNotFoundArgs
  | ModuleUnavailableArgs;
/**
 * Who wrote the change (filled from agent hooks, phase 4).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Attribution".
 */
export type Attribution = 'ai' | 'human' | 'unknown';
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "EdgeKind".
 */
export type EdgeKind =
  | 'calls'
  | 'reads'
  | 'writes'
  | 'mutates'
  | 'inherits'
  | 'overrides'
  | 'imports'
  | 'depends_on'
  | 'lineage'
  | 'joins'
  | 'raises'
  | 'catches'
  | 'flow';
/**
 * certain: proven by static analysis; inferred: plausible (heuristic, f-string SQL, type inference); unresolved: target unknown.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Confidence".
 */
export type Confidence = 'certain' | 'inferred' | 'unresolved';
/**
 * The props of any edge kind; the kind decides which one applies (EdgePropsByKind).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "EdgeProps".
 */
export type EdgeProps =
  CallEdgeProps | AccessEdgeProps | NoProps | ImportEdgeProps | ExceptionEdgeProps | FlowEdgeProps;
/**
 * Which optional resolution step found the call (spec 6.1.3): jedi (step 3) or languageServer (step 4, a call that only the language server reports); both are inferred. Absent for steps 1 and 2 (local scopes, self, cls, super() and workspace imports).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ResolvedBy".
 */
export type ResolvedBy = 'jedi' | 'languageServer';
/**
 * Set by the language-server comparison (resolution step 4, an explicit action) on a calls edge that the engine found. confirmed: the language server reports the call too. notReported: it does not, a disagreement. resolved: the edge ends in an unresolved node, and the language server resolved the call; the edge from the same call site with resolvedBy languageServer shows its target. Absent until the comparison runs.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "LanguageServerCheck".
 */
export type LanguageServerCheck = 'confirmed' | 'notReported' | 'resolved';
/**
 * How a mutates edge changes the attribute's value: subscript (self.x[k] = v), attribute (self.x.y = v), delete (del self.x[k]) or method (a known mutating method such as self.x.append(v)).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "MutationKind".
 */
export type MutationKind = 'subscript' | 'attribute' | 'delete' | 'method';
/**
 * typeOnly: under if TYPE_CHECKING; deferred: inside a function; conditional: inside if or try at module level; lazy: a lazy import (PEP 810); star: from x import *; dynamic: a call of importlib.import_module() or __import__(), inferred when its constant name resolves to a module, unresolved when it does not (module-not-found) or when the name is computed (computed-import).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ImportFlag".
 */
export type ImportFlag = 'typeOnly' | 'deferred' | 'conditional' | 'lazy' | 'star' | 'dynamic';
/**
 * hard: a cycle of import-time edges only; soft: the cycle needs TYPE_CHECKING, deferred or lazy edges.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "CycleKind".
 */
export type CycleKind = 'hard' | 'soft';
/**
 * Why the edge is taken; the UI localizes it. true and false: a condition; loopNext: the next iteration; loopDone: the loop is exhausted; loopElse: exhausted, into the else block; case: a case matched; noMatch: no case matched; exception: to a handler or out of the function; finallyThen: on from a finally block with the jump that entered it; back: back to the loop header, at the end of the loop body or from a continue.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "FlowBranch".
 */
export type FlowBranch =
  | 'true'
  | 'false'
  | 'loopNext'
  | 'loopDone'
  | 'loopElse'
  | 'case'
  | 'noMatch'
  | 'exception'
  | 'finallyThen'
  | 'back';
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Severity".
 */
export type Severity = 'error' | 'warning' | 'information' | 'hint';
/**
 * Stable diagnostic codes; the UI localizes by code and args (DiagnosticArgsByCode) and falls back to the English message. syntax-error: the file does not parse (the last valid graph stays visible). newer-syntax: the file uses syntax newer than the engine's interpreter; with range.revision set, the base version does, so its changes cannot be computed (the working file parses). base-syntax-error: the base version does not parse, so its changes cannot be computed. self-unused: a method does not use self. attribute-outside-init: an instance attribute is first assigned outside the initializers. mro-conflict: the bases allow no consistent method resolution order. duplicate-definition: a name is defined more than once in one scope. import-cycle: modules import each other in a cycle. rules-file-invalid: the side-effect rules file is invalid; the built-in rules still apply. graph-truncated: the engine reached its safety cap or its edge budget (meta.truncated). file-too-large: a file exceeds the size limit and was skipped. file-unreadable: a file is not a regular file or could not be read. symbol-not-found: there is no suitable symbol at the requested position. jedi-unavailable: Jedi failed, the call graph continues without it. jedi-budget-exceeded: Jedi's time budget ran out, the remaining call sites stay unresolved. changes-partial: change information is incomplete. git-unavailable: Git is not available, so there is no diff base. base-unavailable: Git runs, but the repository gives no diff base (BaseUnavailableReason). files-capped: a workspace folder has, or may have, more Python files than the host analyzes. symbol-replaced: the symbol a view showed is gone, and the view shows the one now at the position of its name instead, which the engine does not confirm as the same symbol renamed. The engine never emits git-unavailable, base-unavailable, files-capped and symbol-replaced: the host adds them to its results.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "DiagnosticCode".
 */
export type DiagnosticCode =
  | 'syntax-error'
  | 'newer-syntax'
  | 'base-syntax-error'
  | 'self-unused'
  | 'attribute-outside-init'
  | 'mro-conflict'
  | 'duplicate-definition'
  | 'import-cycle'
  | 'rules-file-invalid'
  | 'graph-truncated'
  | 'file-too-large'
  | 'file-unreadable'
  | 'symbol-not-found'
  | 'jedi-unavailable'
  | 'jedi-budget-exceeded'
  | 'changes-partial'
  | 'git-unavailable'
  | 'base-unavailable'
  | 'files-capped'
  | 'symbol-replaced';
/**
 * The args of any diagnostic; the code decides which def applies (DiagnosticArgsByCode).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "DiagnosticArgs".
 */
export type DiagnosticArgs =
  | DetailArgs
  | NewerSyntaxArgs
  | SelfUnusedArgs
  | AttributeOutsideInitArgs
  | MroConflictArgs
  | DuplicateDefinitionArgs
  | ImportCycleArgs
  | RulesFileInvalidArgs
  | GraphTruncatedArgs
  | FileTooLargeArgs
  | FileUnreadableArgs
  | SymbolNotFoundArgs
  | JediBudgetExceededArgs
  | ChangesPartialArgs
  | GitUnavailableArgs
  | BaseUnavailableArgs
  | FilesCappedArgs
  | SymbolReplacedArgs;
/**
 * The syntax feature of newer-syntax, as a code that the host and the webview localize. except-star: except* (PEP 654). variadic-generics: variadic generics (PEP 646). type-aliases: type aliases (PEP 695). type-parameters: type parameters (PEP 695). f-string-syntax: f-strings (PEP 701). type-parameter-defaults: type parameter defaults (PEP 696). except-without-parentheses: except without parentheses (PEP 758). template-strings: template strings (PEP 750). lazy-imports: lazy imports (PEP 810). comprehension-unpacking: unpacking in comprehensions (PEP 798).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "NewerSyntaxFeature".
 */
export type NewerSyntaxFeature =
  | 'except-star'
  | 'variadic-generics'
  | 'type-aliases'
  | 'type-parameters'
  | 'f-string-syntax'
  | 'type-parameter-defaults'
  | 'except-without-parentheses'
  | 'template-strings'
  | 'lazy-imports'
  | 'comprehension-unpacking';
/**
 * Why the engine rejected the side-effect rules file; the built-in rules still apply. invalidJson: the text is not JSON. schemaViolation: the file does not match shared/side-effect-rules.schema.json (with rule when the problem lies in one rule). duplicateRule: a rule has the id of an earlier rule or of a built-in rule (with rule). unknownRule: disable names an id that no built-in rule has.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "RulesFileInvalidReason".
 */
export type RulesFileInvalidReason =
  'invalidJson' | 'schemaViolation' | 'duplicateRule' | 'unknownRule';
/**
 * Why the engine could not read a file. notRegular: not a regular file, e.g. a directory, a FIFO or a device. notFound: the file does not exist. accessDenied: the file may not be read. decodeFailed: its bytes do not decode in the file's encoding (PEP 263). readFailed: another file system error.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "UnreadableReason".
 */
export type UnreadableReason =
  'notRegular' | 'notFound' | 'accessDenied' | 'decodeFailed' | 'readFailed';
/**
 * Why Git gives no diff base. untrusted: Restricted Mode, in which the Git extension does not run. extensionDisabled: the Git extension is disabled. gitDisabled: git.enabled is false. gitMissing: no Git executable was found. noRepository: the file is in no Git repository. notOpened: its repository is not opened, e.g. a parent folder or an unsafe repository.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "GitUnavailableReason".
 */
export type GitUnavailableReason =
  'untrusted' | 'extensionDisabled' | 'gitDisabled' | 'gitMissing' | 'noRepository' | 'notOpened';
/**
 * Why a repository gives no diff base although Git runs. noCommit: HEAD has no commit yet. invalidMainBranch: hearback.diff.mainBranch is not a valid branch name. mainBranchNotFound: the main branch that hearback.diff.mainBranch names does not exist or shares no history with HEAD. noMainBranch: no candidate of the main-branch detection shares history with HEAD.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "BaseUnavailableReason".
 */
export type BaseUnavailableReason =
  'noCommit' | 'invalidMainBranch' | 'mainBranchNotFound' | 'noMainBranch';

/**
 * Hearback graph model. Single source of truth for the analysis engine (Python), the extension host and the webview (TypeScript). The root is the GraphDocument; the other analysis results (ChangeSummary, IndexResult) and the typed props of every node and edge kind are $defs. Positions are zero-based; 'character' counts UTF-16 code units (LSP semantics).
 */
export interface GraphDocument {
  /**
   * Major version of this schema. Bumped on every incompatible change; ChangeSummary and IndexResult carry the same value.
   */
  schemaVersion: 2;
  view: ViewKind;
  /**
   * Id of the node the request focused on, one of nodes: the symbol that the request named, or else the one at its position, when there is one.
   */
  focus?: string;
  nodes: Node[];
  edges: Edge[];
  diagnostics: Diagnostic[];
  meta: Meta;
}
/**
 * range covers the whole node, a definition from its first decorator to its last statement (cursor sync uses it); selectionRange covers the name of a definition, inside range (the navigation target of a click). props are view-specific facts and must match the props def of the node's kind (NodePropsByKind).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Node".
 */
export interface Node {
  /**
   * Stable identifier, e.g. py:shop.orders.OrderService.place_order, sql:cte:revenue, sql:col:raw.orders.amount_cents.
   */
  id: string;
  kind: NodeKind;
  label: string;
  /**
   * Id of the containing node (the class of a method, the CTE of a column, ...), always a node of the same result: set whenever the result contains the container, absent when it leaves the container out, e.g. the module of a top-level class in the class anatomy.
   */
  parent?: string;
  range?: Range;
  selectionRange?: Range;
  props?: NodeProps;
  change?: ChangeStatus;
  changeDetail?: ChangeDetail;
  attribution?: Attribution;
  /**
   * English fallback text: why the target could not be resolved. Required for kind 'unresolved', which also requires props.reasonCode.
   */
  reason?: string;
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Range".
 */
export interface Range {
  /**
   * Absolute file system path, exactly as the extension passed it to the engine. For a range with a revision of a renamed file, the path the file had in that revision.
   */
  file: string;
  start: Position;
  end: Position;
  /**
   * Git revision (commit SHA) whose text the positions refer to, instead of the working text: set on the ranges of deleted nodes (ghosts) and of evidence that exists only in the base version. Such ranges never take part in cursor sync; navigation opens that revision.
   */
  revision?: string;
}
/**
 * Zero-based line and UTF-16 code unit offset within the line.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Position".
 */
export interface Position {
  line: number;
  character: number;
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "PackageProps".
 */
export interface PackageProps {
  /**
   * An implicit namespace package (PEP 420): a directory without __init__.py.
   */
  namespace?: boolean;
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ModuleProps".
 */
export interface ModuleProps {
  /**
   * The module is the __init__.py of a regular package, whose submodules have it as their parent.
   */
  packageInit?: boolean;
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ClassProps".
 */
export interface ClassProps {
  /**
   * The base class expressions as written, e.g. BaseClient or Generic[T].
   */
  bases?: string[];
  /**
   * The decorator expressions as written, without '@', e.g. dataclass(frozen=True).
   */
  decorators?: string[];
  /**
   * The method resolution order (C3) as ids, starting with the class itself: workspace classes by their node ids, classes outside the workspace by their symbol ids (py:<dotted name>, e.g. py:builtins.object), and a base that cannot be resolved by the id of its unresolved node (unresolved:<class id>/<expression>), which the class's inherits edge targets. Classes outside the workspace and unresolved bases enter C3 with object as their only base; the side panel marks both. The list ends where mroError stops it, and after at most 100 classes.
   *
   * @maxItems 100
   */
  mro?: string[];
  /**
   * English text: why no consistent method resolution order exists (diagnostic mro-conflict).
   */
  mroError?: string;
  /**
   * LCOM4-like groups: the ids of methods and attributes that belong together. More than one group means the class consists of independent parts. Constructors, static and class methods, methods that do not use self and methods with dynamic self access are left out.
   */
  components?: string[][];
  /**
   * The class is defined in another workspace file and appears only as a context card, for example a base class of a class in the analyzed file.
   */
  context?: boolean;
  matrix?: StateMatrix;
}
/**
 * The state matrix of a class: methods and properties × attributes with R, W or RW (mutates counts as W).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "StateMatrix".
 */
export interface StateMatrix {
  /**
   * Ids of the class's methods and properties, in display order; when compared, deleted ones (ghosts) included.
   */
  rows: string[];
  /**
   * Attribute ids, in display order, inherited attributes included; when compared, deleted ones (ghosts) included.
   */
  columns: string[];
  /**
   * The non-empty cells; when compared, also the cells that only the base version fills (change deleted).
   */
  cells: StateCell[];
}
/**
 * One cell of the state matrix. When compared, change is added (the base version has no access), modified (the access differs, e.g. R instead of RW), deleted (only the base version has an access, and access gives it) or unchanged.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "StateCell".
 */
export interface StateCell {
  /**
   * Id of a method or property, one of StateMatrix.rows.
   */
  row: string;
  /**
   * Attribute id, one of StateMatrix.columns.
   */
  column: string;
  access: StateAccess;
  change?: ChangeStatus;
}
/**
 * Props of functions and methods.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "FunctionProps".
 */
export interface FunctionProps {
  /**
   * The parameter list and return annotation as written, e.g. (self, url: str) -> bytes.
   */
  signature?: string;
  /**
   * All parameters in order, the receiver of an instance or class method included.
   */
  parameters?: Parameter[];
  async?: boolean;
  /**
   * The decorator expressions as written, without '@'.
   */
  decorators?: string[];
  visibility?: Visibility;
  methodKind?: MethodKind;
  group?: MethodGroup;
  /**
   * Decorated with @abstractmethod.
   */
  abstract?: boolean;
  /**
   * The signatures of the @overload stubs folded into this implementation.
   */
  overloads?: string[];
  /**
   * The method does not use its receiver (diagnostic self-unused).
   */
  selfUnused?: boolean;
  metrics?: Metrics;
  sideEffects?: SideEffect[];
  /**
   * False when calls with unresolved targets may add side effects or exceptions the analysis cannot see ('may raise more').
   */
  sideEffectsComplete?: boolean;
  /**
   * Exceptions that may leave the function: its own raises that no handler of it surely catches (certain) and exceptions propagated from its callees (inferred, with via). python/callGraph draws them as raises edges, together with the raises that a handler surely catches (ExceptionEdgeProps.handled).
   */
  raises?: ExceptionInfo[];
  /**
   * Exceptions its handlers catch; python/callGraph draws them as catches edges.
   */
  catches?: ExceptionInfo[];
  /**
   * Names of the builtins it calls, e.g. print. Builtins are not call targets.
   */
  builtinCalls?: string[];
  /**
   * The method accesses its receiver dynamically, e.g. getattr(self, name) or vars(self).
   */
  dynamicSelfAccess?: boolean;
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Parameter".
 */
export interface Parameter {
  name: string;
  kind: ParameterKind;
  /**
   * The annotation as written.
   */
  annotation?: string;
  /**
   * The default value as written.
   */
  default?: string;
}
/**
 * Neutral metrics of a function.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Metrics".
 */
export interface Metrics {
  /**
   * Cyclomatic complexity (McCabe, counted as radon does).
   */
  complexity: number;
  /**
   * Deepest nesting of if, for, while, try, with and match blocks.
   */
  nesting: number;
  /**
   * Lines from the first decorator to the end.
   */
  lines: number;
  /**
   * Lines without blank and comment-only lines.
   */
  sloc: number;
  /**
   * Number of parameters without the receiver: the first parameter of an instance or class method, whatever its name.
   */
  parameters: number;
}
/**
 * A side effect found by a rule of the side-effect rules (built-in or from hearback.sideEffects.rulesFile). confidence is certain when import resolution or the builtins prove the matched name, inferred for a method name on an unknown receiver.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "SideEffect".
 */
export interface SideEffect {
  category: SideEffectCategory;
  /**
   * Id of the rule that matched, e.g. output.print. The UI localizes built-in rule ids.
   */
  rule: string;
  /**
   * The fallback text: the description of the rule that matched, as its rules file gives it (English for the built-in rules). The UI shows it for rules from hearback.sideEffects.rulesFile.
   */
  description: string;
  confidence: FactConfidence;
  /**
   * What matched, as written, e.g. self.session.request.
   */
  detail?: string;
  /**
   * Every place where it happens; at least one.
   */
  evidence: Range[];
}
/**
 * An exception a function raises or catches.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ExceptionInfo".
 */
export interface ExceptionInfo {
  /**
   * The exception as written, e.g. RuntimeError or requests.HTTPError.
   */
  type: string;
  /**
   * Symbol id of the exception class, when it is resolved: the class node's id for a workspace class, py:<dotted name> otherwise, e.g. py:builtins.RuntimeError. In python/callGraph the raises or catches edge targets the node with this id; other views have that node only when the class itself belongs to them.
   */
  target?: string;
  confidence: FactConfidence;
  /**
   * For a propagated exception: the ids of the called functions it comes through.
   */
  via?: string[];
  /**
   * Where it comes from in this function: raise statements, except clauses, or for a propagated exception the calls it comes through.
   */
  evidence?: Range[];
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "AttributeProps".
 */
export interface AttributeProps {
  scope: AttributeScope;
  /**
   * The annotation as written.
   */
  annotation?: string;
  /**
   * For class attributes: the value assigned in the class body, as written.
   */
  default?: string;
  /**
   * Where the attribute is assigned (rebound, not mutated).
   */
  assignments?: AttributeAssignment[];
  /**
   * The attribute is first assigned outside the initializers (diagnostic attribute-outside-init).
   */
  outsideInit?: boolean;
  /**
   * Id of the class that defines the attribute: the first class along the MRO that assigns it. The attribute's id starts with it. A card lists an attribute whose owner is another class as inherited.
   */
  owner?: string;
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "AttributeAssignment".
 */
export interface AttributeAssignment {
  /**
   * Id of the function or method that assigns it; absent for the class body.
   */
  method?: string;
  range: Range;
}
/**
 * A property: its accessors fold into one node.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "PropertyProps".
 */
export interface PropertyProps {
  accessors?: PropertyAccessor[];
}
/**
 * One accessor of a property; range covers its definition from its first decorator.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "PropertyAccessor".
 */
export interface PropertyAccessor {
  kind: AccessorKind;
  /**
   * The accessor's parameter list and return annotation as written.
   */
  signature?: string;
  range?: Range;
}
/**
 * For kinds without props of their own in this schema version (parameter, variable, the SQL and dbt objects until phase 2, and edges such as inherits): props, if present, must be empty.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "NoProps".
 */
export interface NoProps {}
/**
 * Props of the control-flow node kinds.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "FlowNodeProps".
 */
export interface FlowNodeProps {
  /**
   * On an exit: the exceptional exit that uncaught exceptions reach.
   */
  exceptional?: boolean;
  /**
   * On a block: the number of simple statements merged into it; the label shows the first.
   */
  statements?: number;
  /**
   * No path from the entry reaches the node, e.g. code after a return.
   */
  unreachable?: boolean;
  /**
   * A return, raise, break or continue that leaves before the end of its function or loop body.
   */
  earlyExit?: boolean;
  /**
   * When compared: the number of base lines deleted at this place.
   */
  removedLines?: number;
}
/**
 * A target outside the workspace. Calls and imports collapse into one node per top-level package, with the id py:<package> (py:os for os.path); the views show it collapsed and list its names when it is expanded (spec 6.1.5). A module below a namespace package of the workspace that the workspace lacks, which a portion outside it may provide, gets the node of the first part of its name outside the workspace instead (py:google.protobuf, with package google), inside the node of that namespace package, which holds the id py:google. An exception class outside the workspace gets a node of its own, with the id py:<symbol>, for raises and catches edges.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ExternalProps".
 */
export interface ExternalProps {
  group: ExternalGroup;
  /**
   * The top-level package name, e.g. json, os or builtins.
   */
  package: string;
  /**
   * On a package node: the dotted names behind its edges, sorted, e.g. os and os.path for import os and import os.path, or json.dumps for a call of json.dumps.
   */
  names?: string[];
  /**
   * On an exception node: the exception class as a dotted name, as the imports resolve it, e.g. builtins.TimeoutError or requests.HTTPError.
   */
  symbol?: string;
}
/**
 * Props of unresolved nodes. args must match the def of the reasonCode (UnresolvedArgsByCode).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "UnresolvedProps".
 */
export interface UnresolvedProps {
  /**
   * The expression that could not be resolved, as written, e.g. getattr(self, name)().
   */
  expression?: string;
  reasonCode: UnresolvedReasonCode;
  args?: UnresolvedArgs;
}
/**
 * Args of dynamic-call.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "DynamicCallArgs".
 */
export interface DynamicCallArgs {
  /**
   * The builtin that looks the target up, e.g. getattr.
   */
  function: string;
}
/**
 * For codes without args (subscript-call, computed-import and computed-class): args, if present, must be empty.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "NoArgs".
 */
export interface NoArgs {}
/**
 * Args of local-value.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "LocalValueArgs".
 */
export interface LocalValueArgs {
  /**
   * The local variable or parameter that holds the target.
   */
  name: string;
}
/**
 * Args of unknown-receiver-type, type-resolution-off and type-resolution-skipped.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ReceiverArgs".
 */
export interface ReceiverArgs {
  /**
   * The receiver as written, e.g. self.session or c.
   */
  receiver: string;
  /**
   * The called method's name, e.g. request.
   */
  method: string;
}
/**
 * Args of external-base.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ExternalBaseArgs".
 */
export interface ExternalBaseArgs {
  /**
   * The base class outside the workspace where the lookup ended, as a dotted name, e.g. requests.Session.
   */
  base: string;
  /**
   * The name that was looked up.
   */
  name: string;
}
/**
 * Args of never-assigned.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "NeverAssignedArgs".
 */
export interface NeverAssignedArgs {
  /**
   * The attribute's name.
   */
  attribute: string;
}
/**
 * Args of undefined-name.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "UndefinedNameArgs".
 */
export interface UndefinedNameArgs {
  /**
   * The undefined name.
   */
  name: string;
  /**
   * For a from-import: the dotted name of the workspace module that does not define it.
   */
  module?: string;
}
/**
 * Args of module-not-found.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ModuleNotFoundArgs".
 */
export interface ModuleNotFoundArgs {
  /**
   * The module as written, e.g. .missing or shop.missing.
   */
  module: string;
}
/**
 * Args of module-unavailable.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ModuleUnavailableArgs".
 */
export interface ModuleUnavailableArgs {
  /**
   * The dotted name of the workspace module whose text the engine could not read or parse, e.g. shop.big.
   */
  module: string;
  /**
   * The name that was looked up: one the module may define, or a member of a class from it.
   */
  name: string;
}
/**
 * What kind of change a node saw, next to its change status, so that later phases can treat some changes as understood without changing the rule for 'modified'.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ChangeDetail".
 */
export interface ChangeDetail {
  /**
   * Only formatting or comments changed; the node stays unchanged.
   */
  formattingOnly?: boolean;
  /**
   * Only the docstring changed; the node is modified.
   */
  docstringOnly?: boolean;
  /**
   * Only the order of the module's imports changed; the module is modified.
   */
  importsReorderedOnly?: boolean;
  /**
   * Only the order of the members changed; the class or module is modified, the members are not.
   */
  membersReorderedOnly?: boolean;
  /**
   * Number of nested definitions, at any depth, that are added, modified or deleted. Containers count only their own statements for their own status.
   */
  changedDescendants?: number;
  /**
   * Id of the base version's node that this added node was renamed from; that node gets no ghost. A control flow's entry node, whatever its own status, carries the base id of its renamed function.
   */
  renamedFrom?: string;
}
/**
 * props are view-specific facts and must match the props def of the edge's kind (EdgePropsByKind).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Edge".
 */
export interface Edge {
  id: string;
  kind: EdgeKind;
  /**
   * Id of a node of the same document.
   */
  source: string;
  /**
   * Id of a node of the same document.
   */
  target: string;
  confidence: Confidence;
  /**
   * Where in the code the edge comes from (e.g. every call site).
   */
  evidence?: Range[];
  props?: EdgeProps;
  change?: ChangeStatus;
}
/**
 * Props of calls edges: which optional resolution step found the call, and how the language-server comparison judged it.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "CallEdgeProps".
 */
export interface CallEdgeProps {
  resolvedBy?: ResolvedBy;
  languageServer?: LanguageServerCheck;
}
/**
 * Props of reads, writes and mutates edges.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "AccessEdgeProps".
 */
export interface AccessEdgeProps {
  mutation?: MutationKind;
  /**
   * For mutation 'method': the mutating method's name, e.g. append.
   */
  method?: string;
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ImportEdgeProps".
 */
export interface ImportEdgeProps {
  /**
   * Set only when every import statement or dynamic import behind the edge has the flag.
   */
  flags?: ImportFlag[];
  cycle?: ImportCycle;
}
/**
 * Membership of the edge in an import cycle (diagnostic import-cycle).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ImportCycle".
 */
export interface ImportCycle {
  /**
   * Number of the cycle (strongly connected component), equal for all its edges.
   */
  index: number;
  kind: CycleKind;
}
/**
 * Props of raises and catches edges. python/callGraph draws them from a function or method to the exception class: its class node for a workspace class, an external node with symbol otherwise, or an unresolved node (computed-class, undefined-name) when the class cannot be determined. FunctionProps.raises, without the handled raises, and FunctionProps.catches carry the same facts in every view that has the function.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ExceptionEdgeProps".
 */
export interface ExceptionEdgeProps {
  /**
   * For a propagated exception (inferred): the ids of the called functions it comes through.
   */
  via?: string[];
  /**
   * On a raises edge: a handler of the same function surely catches the exception, so it does not propagate to callers.
   */
  handled?: boolean;
}
/**
 * Props of flow edges. branch gives the label; exceptional and back decide how the edge is drawn and laid out. Every edge with branch exception is exceptional, every edge with branch back is back, and a finallyThen edge is either when the jump that entered the finally block was one.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "FlowEdgeProps".
 */
export interface FlowEdgeProps {
  branch?: FlowBranch;
  /**
   * A source fragment shown with the branch label, e.g. the exception type of an exception edge or the pattern of a case.
   */
  text?: string;
  /**
   * The edge is taken when an exception is raised: an exception edge, or an edge that carries an exception on, such as finallyThen after an exception. Inferred and drawn dashed.
   */
  exceptional?: boolean;
  /**
   * The edge leads back to a loop header: a back edge, or an edge that ends an iteration on the way, such as finallyThen after a continue. The layout reverses it.
   */
  back?: boolean;
}
/**
 * A finding of an analysis. args must match the def of its code (DiagnosticArgsByCode).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Diagnostic".
 */
export interface Diagnostic {
  severity: Severity;
  code: DiagnosticCode;
  /**
   * English fallback text.
   */
  message: string;
  args?: DiagnosticArgs;
  /**
   * Absolute path of the file that a diagnostic about a whole file concerns, such as file-too-large or file-unreadable, exactly as the host passed it. A diagnostic with a range names its file in range.file.
   */
  file?: string;
  range?: Range;
  /**
   * Id of the node the diagnostic belongs to, a node of the same result.
   */
  nodeId?: string;
}
/**
 * Args of syntax-error, base-syntax-error and jedi-unavailable.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "DetailArgs".
 */
export interface DetailArgs {
  /**
   * The failing component's own message in English, e.g. CPython's expected ':' or the type of Jedi's exception.
   */
  detail: string;
}
/**
 * Args of newer-syntax.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "NewerSyntaxArgs".
 */
export interface NewerSyntaxArgs {
  feature: NewerSyntaxFeature;
  /**
   * The first Python version that has the feature, e.g. 3.11.
   */
  requiredVersion: string;
  /**
   * The version of the engine's interpreter, e.g. 3.10.20.
   */
  runningVersion: string;
}
/**
 * Args of self-unused.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "SelfUnusedArgs".
 */
export interface SelfUnusedArgs {
  /**
   * The method's name.
   */
  method: string;
}
/**
 * Args of attribute-outside-init.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "AttributeOutsideInitArgs".
 */
export interface AttributeOutsideInitArgs {
  /**
   * The attribute's name.
   */
  attribute: string;
  /**
   * The name of the method that assigns it first.
   */
  method: string;
}
/**
 * Args of mro-conflict.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "MroConflictArgs".
 */
export interface MroConflictArgs {
  /**
   * The name of the class that has no consistent method resolution order.
   */
  className: string;
}
/**
 * Args of duplicate-definition.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "DuplicateDefinitionArgs".
 */
export interface DuplicateDefinitionArgs {
  /**
   * The name that is defined more than once in its scope.
   */
  name: string;
}
/**
 * Args of import-cycle.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ImportCycleArgs".
 */
export interface ImportCycleArgs {
  /**
   * A closed walk through the cycle's dotted module names in import order, separated by ' → ', from the first module back to it, e.g. a → b → a; a module occurs more than once when the cycle is no simple ring (a → b → a → c → a), and a walk longer than 400 code points is cut with … before the way back.
   */
  modules: string;
  /**
   * The number of modules in the cycle.
   */
  count: number;
  kind: CycleKind;
}
/**
 * Args of rules-file-invalid. The engine sets reason for every problem with the file's contents, which the UI localizes; the host's own problems with reading the file carry no reason and a detail in the display language.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "RulesFileInvalidArgs".
 */
export interface RulesFileInvalidArgs {
  /**
   * Absolute path of the rules file.
   */
  path: string;
  /**
   * What is wrong, without the file's contents: where in the file and which rule of the schema, for the log and as the fallback. English when the engine reports it.
   */
  detail: string;
  reason?: RulesFileInvalidReason;
  /**
   * The index of the rule at fault in rules, when one rule is.
   */
  rule?: number;
}
/**
 * Args of graph-truncated.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "GraphTruncatedArgs".
 */
export interface GraphTruncatedArgs {
  /**
   * The safety cap on nodes: 10 × maxNodes, at most 10,000 nodes, and at most 3,000 for a control flow or a call graph.
   */
  limit: number;
  /**
   * Set when the document reached its edge budget, 4 × limit edges, but not limit nodes: that budget. A control flow stops building there (exception edges fan out from every node that may raise to every handler) and holds fewer nodes than limit; a class anatomy or a call graph keeps all its nodes and the edges at its focus first.
   */
  edges?: number;
}
/**
 * Args of file-too-large.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "FileTooLargeArgs".
 */
export interface FileTooLargeArgs {
  /**
   * The file's size in bytes.
   */
  size: number;
  /**
   * The largest size the engine reads, in bytes.
   */
  limit: number;
}
/**
 * Args of file-unreadable.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "FileUnreadableArgs".
 */
export interface FileUnreadableArgs {
  reason: UnreadableReason;
}
/**
 * Args of symbol-not-found.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "SymbolNotFoundArgs".
 */
export interface SymbolNotFoundArgs {
  /**
   * The requested symbol id, when the request named one; otherwise the diagnostic's range marks the requested position.
   */
  symbol?: string;
}
/**
 * Args of jedi-budget-exceeded.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "JediBudgetExceededArgs".
 */
export interface JediBudgetExceededArgs {
  /**
   * Jedi's time budget per request, in milliseconds.
   */
  budgetMs: number;
  /**
   * The number of call sites left unresolved (type-resolution-skipped).
   */
  skipped: number;
}
/**
 * Args of changes-partial.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ChangesPartialArgs".
 */
export interface ChangesPartialArgs {
  /**
   * The number of changed files without change information: those in WorkspaceFiles.omittedBases, and those the engine left uncompared because its time for comparing files anew in this request was spent. Repeated requests of the same engine session compare them: each takes on at least one changed file that no earlier request took on, and a request that finds no such file compares every file it needs (ADR 016).
   */
  files: number;
}
/**
 * Args of git-unavailable, which only the host emits.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "GitUnavailableArgs".
 */
export interface GitUnavailableArgs {
  reason: GitUnavailableReason;
}
/**
 * Args of base-unavailable, which only the host emits. Each reason takes exactly its value: value for invalidMainBranch, mainBranch for mainBranchNotFound and candidates for noMainBranch. The values come from the settings and from Git as the host shows them: on one line, cut after 80 characters with an ellipsis.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "BaseUnavailableArgs".
 */
export interface BaseUnavailableArgs {
  reason: BaseUnavailableReason;
  /**
   * invalidMainBranch: the value of hearback.diff.mainBranch.
   */
  value?: string;
  /**
   * mainBranchNotFound: the main branch that hearback.diff.mainBranch names.
   */
  mainBranch?: string;
  /**
   * noMainBranch: the branches that the detection tried, in order.
   */
  candidates?: string[];
}
/**
 * Args of files-capped, which only the host emits: the views and the index leave out the folder's files beyond the limit, or the files that the search did not reach (searchLimited).
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "FilesCappedArgs".
 */
export interface FilesCappedArgs {
  /**
   * Absolute path of the workspace folder.
   */
  root: string;
  /**
   * The most Python files that the host analyzes per workspace folder.
   */
  limit: number;
  /**
   * The number of the folder's Python files that the host would analyze without the limit; a lower bound when searchLimited is true.
   */
  total: number;
  /**
   * True when the file search stopped at its own result limit, so the folder may hold more Python files than total.
   */
  searchLimited?: boolean;
}
/**
 * Args of symbol-replaced, which only the host emits: the symbol a view showed is gone, and the view shows the one at the position of its name instead.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "SymbolReplacedArgs".
 */
export interface SymbolReplacedArgs {
  /**
   * The id of the symbol the view showed, which the engine no longer finds.
   */
  symbol: string;
  /**
   * The id of the symbol the view shows instead, found at the position of the other one's name.
   */
  shown: string;
}
/**
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Meta".
 */
export interface Meta {
  engineVersion: string;
  durationMs: number;
  /**
   * Git revision (commit SHA) of the diff base the result was compared with, also when nothing changed. Absent when the request did not compare.
   */
  baseRevision?: string;
  /**
   * SQL dialect used for parsing.
   */
  dialect?: string;
  /**
   * True when the engine reached its safety cap (10 × hearback.graph.maxNodes, at most 10,000 nodes, and at most 3,000 for a control flow or a call graph) or its edge budget (4 × that cap in edges) and cut the graph; a graph-truncated diagnostic explains it. The webview collapses graphs above maxNodes itself.
   */
  truncated?: boolean;
}
/**
 * The args def of every diagnostic code, as a type-level mapping (never sent). Diagnostic.args must match the def of the diagnostic's code; the localized texts of host and webview interpolate these names.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "DiagnosticArgsByCode".
 */
export interface DiagnosticArgsByCode {
  'syntax-error': DetailArgs;
  'newer-syntax': NewerSyntaxArgs;
  'base-syntax-error': DetailArgs;
  'self-unused': SelfUnusedArgs;
  'attribute-outside-init': AttributeOutsideInitArgs;
  'mro-conflict': MroConflictArgs;
  'duplicate-definition': DuplicateDefinitionArgs;
  'import-cycle': ImportCycleArgs;
  'rules-file-invalid': RulesFileInvalidArgs;
  'graph-truncated': GraphTruncatedArgs;
  'file-too-large': FileTooLargeArgs;
  'file-unreadable': FileUnreadableArgs;
  'symbol-not-found': SymbolNotFoundArgs;
  'jedi-unavailable': DetailArgs;
  'jedi-budget-exceeded': JediBudgetExceededArgs;
  'changes-partial': ChangesPartialArgs;
  'git-unavailable': GitUnavailableArgs;
  'base-unavailable': BaseUnavailableArgs;
  'files-capped': FilesCappedArgs;
  'symbol-replaced': SymbolReplacedArgs;
}
/**
 * The args def of every unresolved reason code, as a type-level mapping (never sent). UnresolvedProps.args must match the def of its reasonCode; the localized texts of host and webview interpolate these names.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "UnresolvedArgsByCode".
 */
export interface UnresolvedArgsByCode {
  'dynamic-call': DynamicCallArgs;
  'subscript-call': NoArgs;
  'local-value': LocalValueArgs;
  'unknown-receiver-type': ReceiverArgs;
  'type-resolution-off': ReceiverArgs;
  'type-resolution-skipped': ReceiverArgs;
  'external-base': ExternalBaseArgs;
  'never-assigned': NeverAssignedArgs;
  'undefined-name': UndefinedNameArgs;
  'computed-import': NoArgs;
  'module-not-found': ModuleNotFoundArgs;
  'module-unavailable': ModuleUnavailableArgs;
  'computed-class': NoArgs;
}
/**
 * The props def of every node kind, as a type-level mapping (never sent). Node.props must match the def of the node's kind.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "NodePropsByKind".
 */
export interface NodePropsByKind {
  package: PackageProps;
  module: ModuleProps;
  class: ClassProps;
  function: FunctionProps;
  method: FunctionProps;
  attribute: AttributeProps;
  property: PropertyProps;
  parameter: NoProps;
  variable: NoProps;
  statement: NoProps;
  query: NoProps;
  subquery: NoProps;
  cte: NoProps;
  table: NoProps;
  view: NoProps;
  column: NoProps;
  model: NoProps;
  source: NoProps;
  seed: NoProps;
  snapshot: NoProps;
  entry: FlowNodeProps;
  exit: FlowNodeProps;
  block: FlowNodeProps;
  condition: FlowNodeProps;
  loop: FlowNodeProps;
  try: FlowNodeProps;
  handler: FlowNodeProps;
  finally: FlowNodeProps;
  with: FlowNodeProps;
  match: FlowNodeProps;
  case: FlowNodeProps;
  return: FlowNodeProps;
  raise: FlowNodeProps;
  break: FlowNodeProps;
  continue: FlowNodeProps;
  external: ExternalProps;
  unresolved: UnresolvedProps;
}
/**
 * The props def of every edge kind, as a type-level mapping (never sent). Edge.props must match the def of the edge's kind.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "EdgePropsByKind".
 */
export interface EdgePropsByKind {
  calls: CallEdgeProps;
  reads: AccessEdgeProps;
  writes: AccessEdgeProps;
  mutates: AccessEdgeProps;
  inherits: NoProps;
  overrides: NoProps;
  imports: ImportEdgeProps;
  depends_on: NoProps;
  lineage: NoProps;
  joins: NoProps;
  raises: ExceptionEdgeProps;
  catches: ExceptionEdgeProps;
  flow: FlowEdgeProps;
}
/**
 * Result of diff/compare: the outline of one file, with change status per symbol when compared with a base, and the line hunks.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "ChangeSummary".
 */
export interface ChangeSummary {
  /**
   * Equal to GraphDocument.schemaVersion.
   */
  schemaVersion: 2;
  /**
   * The analyzed file, exactly as the extension passed it.
   */
  file: string;
  /**
   * The dotted module name derived from the file path and the source roots, e.g. shop.orders.
   */
  module: string;
  /**
   * The base revision the symbols were compared with; absent without a base. meta.baseRevision carries the same value.
   */
  baseRevision?: string;
  /**
   * The module, its classes, functions, methods and properties, with change and changeDetail when compared; deleted symbols as ghosts whose ranges carry the base revision.
   */
  symbols: Node[];
  /**
   * Line hunks between the base and the working text; empty without a base.
   */
  hunks: Hunk[];
  diagnostics: Diagnostic[];
  meta: Meta;
}
/**
 * One changed run of lines: the base lines are replaced by the working lines.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "Hunk".
 */
export interface Hunk {
  base: LineSpan;
  working: LineSpan;
}
/**
 * A run of count lines from the zero-based line start. With count 0 (an insertion or deletion), start is the line before which it happens.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "LineSpan".
 */
export interface LineSpan {
  start: number;
  count: number;
}
/**
 * Result of python/indexFiles: the engine parsed one batch of workspace files into its per-file summaries.
 *
 * This interface was referenced by `GraphDocument`'s JSON-Schema
 * via the `definition` "IndexResult".
 */
export interface IndexResult {
  /**
   * Equal to GraphDocument.schemaVersion.
   */
  schemaVersion: 2;
  /**
   * The workspace folder of the batch, exactly as the extension passed it.
   */
  root: string;
  /**
   * Number of files in the batch.
   */
  files: number;
  /**
   * Files read and parsed for this request.
   */
  parsed: number;
  /**
   * Files whose cached summary was still valid.
   */
  reused: number;
  /**
   * Files that could not be read or parsed (file-too-large, file-unreadable, syntax-error, newer-syntax); each diagnostic names its file in file, or in range.file when it has a range.
   */
  diagnostics: Diagnostic[];
  meta: Meta;
}

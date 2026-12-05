// A collapsed group drawn as one box with the number of nodes it hides (WP21 for the class anatomy;
// WP22 for the other views: a class or function of the call graph, a statement of the control flow
// that contains others, a package of the module graph). The page offers to expand it, in words that
// fit what the group contains.
import * as l10n from '@vscode/l10n';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { Node } from '../../../../src/shared/generated/graph';
import { FLOW_NODE_KINDS } from '../../graph/aria';
import { changeOf, hasKind } from '../../graph/documentIndex';
import type { SummaryNode as SummaryFlowNode } from '../../graph/toReactFlow';
import { useGraphActions } from '../../views/graphActions';
import {
  ChangeMark,
  HiddenChangesMark,
  changeClass,
  classNames,
  slotHiddenChanges,
} from '../ChangeMark';
import { KindIcon } from '../icons/KindIcon';

/** What expanding the group shows: the modules of a package, the statements of a block, members. */
export function expandText(node: Node): string {
  if (hasKind(node, 'module', 'package')) {
    return l10n.t('Show the modules of {name}', { name: node.label });
  }
  if (hasKind(node, ...FLOW_NODE_KINDS)) {
    return l10n.t('Show the statements of {name}', { name: node.label });
  }
  return l10n.t('Show the members of {name}', { name: node.label });
}

export function SummaryNode({ data }: NodeProps<SummaryFlowNode>) {
  const { node, hidden, changedInside } = data.model;
  const actions = useGraphActions();
  const change = changeOf(node);
  const hiddenChanges = slotHiddenChanges(change, changedInside);
  const count = `+${String(hidden)}`;
  const expand = expandText(node);
  return (
    <div className={classNames('graph-box', 'is-summary', changeClass(change))} title={node.label}>
      <Handle
        type="target"
        position={Position.Left}
        className="node-handle node-handle--left"
        isConnectable={false}
      />
      {hiddenChanges === undefined ? (
        <ChangeMark change={change} keepSlot />
      ) : (
        <HiddenChangesMark count={hiddenChanges} />
      )}
      <KindIcon node={node} className="icon--kind" />
      <span className="graph-box__label">{node.label}</span>
      {actions === undefined ? (
        <span className="graph-box__count" aria-hidden="true">
          {count}
        </span>
      ) : (
        <button
          type="button"
          className="graph-box__count"
          // One box is in the tab order (P1-115); the details pane offers the same expand button.
          tabIndex={-1}
          title={expand}
          onClick={() => {
            actions.expand(node.id);
          }}
        >
          <span aria-hidden="true">{count}</span>
          <span className="visually-hidden">{expand}</span>
        </button>
      )}
      <Handle
        type="source"
        position={Position.Right}
        className="node-handle node-handle--right"
        isConnectable={false}
      />
    </div>
  );
}

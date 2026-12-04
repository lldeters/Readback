// A collapsed group drawn as one box with the number of nodes it hides (WP21 for the class anatomy;
// WP22 extends it for the other views). The page offers to expand it.
import * as l10n from '@vscode/l10n';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { changeOf } from '../../graph/documentIndex';
import type { SummaryNode as SummaryFlowNode } from '../../graph/toReactFlow';
import { useGraphActions } from '../../views/graphActions';
import { ChangeMark, changeClass, classNames } from '../ChangeMark';
import { KindIcon } from '../icons/KindIcon';

export function SummaryNode({ data }: NodeProps<SummaryFlowNode>) {
  const { node, hidden } = data.model;
  const actions = useGraphActions();
  const change = changeOf(node);
  const count = `+${String(hidden)}`;
  return (
    <div className={classNames('graph-box', 'is-summary', changeClass(change))} title={node.label}>
      <Handle
        type="target"
        position={Position.Left}
        className="node-handle node-handle--left"
        isConnectable={false}
      />
      <ChangeMark change={change} keepSlot />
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
          title={l10n.t('Show the members of {name}', { name: node.label })}
          onClick={() => {
            actions.expand(node.id);
          }}
        >
          <span aria-hidden="true">{count}</span>
          <span className="visually-hidden">
            {l10n.t('Show the members of {name}', { name: node.label })}
          </span>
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

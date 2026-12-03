// A node drawn as one box: a function or method of the call graph, or an unresolved target next
// to the class cards (WP21 draws the boxes of the class anatomy; WP22 adds what the call graph
// needs). The box has one source and one target handle of its own; ELK's route decides where an
// edge actually runs.
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { changeOf, hasKind } from '../../graph/documentIndex';
import type { FunctionNode as FunctionFlowNode } from '../../graph/toReactFlow';
import { unresolvedReasonText } from '../../l10n/unresolvedReasons';
import { ChangeMark, changeClass, classNames } from '../ChangeMark';
import { KindIcon } from '../icons/KindIcon';

export function FunctionNode({ data }: NodeProps<FunctionFlowNode>) {
  const { node } = data.model;
  const change = changeOf(node);
  const unresolved = hasKind(node, 'unresolved');
  return (
    <div
      className={classNames('graph-box', changeClass(change), unresolved && 'is-unresolved')}
      title={unresolved ? `${node.label}\n${unresolvedReasonText(node)}` : node.label}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="node-handle node-handle--left"
        isConnectable={false}
      />
      <ChangeMark change={change} keepSlot />
      <KindIcon node={node} className="icon--kind" />
      <span className="graph-box__label">{node.label}</span>
      <Handle
        type="source"
        position={Position.Right}
        className="node-handle node-handle--right"
        isConnectable={false}
      />
    </div>
  );
}

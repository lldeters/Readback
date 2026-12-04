// A node drawn as one box: a function, method, class, external package or unresolved target of the
// call graph, or an unresolved target next to the class cards (WP21 draws the boxes of the class
// anatomy; WP22 adds what the call graph needs). In the call graph an unresolved target shows its
// localized reason below its label, in the lines the builder measured (callGraphBox()). The box has
// one source and one target handle of its own; ELK's route decides where an edge actually runs.
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { Node } from '../../../../src/shared/generated/graph';
import { changeOf, hasKind, propsOf } from '../../graph/documentIndex';
import type { FunctionNode as FunctionFlowNode } from '../../graph/toReactFlow';
import { unresolvedReasonText } from '../../l10n/unresolvedReasons';
import { ChangeMark, changeClass, classNames } from '../ChangeMark';
import { KindIcon } from '../icons/KindIcon';

/** The tooltip: the label, then an unresolved target's reason or the names behind a package. */
function tooltipOf(node: Node): string {
  if (hasKind(node, 'unresolved')) {
    return `${node.label}\n${unresolvedReasonText(node)}`;
  }
  if (hasKind(node, 'external')) {
    const names = propsOf(node)?.names;
    if (Array.isArray(names) && names.length > 0) {
      return [node.label, ...names.filter((name) => typeof name === 'string')].join('\n');
    }
  }
  return node.label;
}

export function FunctionNode({ data }: NodeProps<FunctionFlowNode>) {
  const { node, reason } = data.model;
  const change = changeOf(node);
  const unresolved = hasKind(node, 'unresolved');
  const reasonLines = reason ?? [];
  return (
    <div
      className={classNames(
        'graph-box',
        changeClass(change),
        unresolved && 'is-unresolved',
        reasonLines.length > 0 && 'graph-box--reason',
      )}
      title={tooltipOf(node)}
    >
      <Handle
        type="target"
        position={Position.Left}
        className="node-handle node-handle--left"
        isConnectable={false}
      />
      <div className="graph-box__line">
        <ChangeMark change={change} keepSlot />
        <KindIcon node={node} className="icon--kind" />
        <span className="graph-box__label">{node.label}</span>
      </div>
      {reasonLines.map((line, position) => (
        // The lines of one text, which never change order.
        <span key={String(position)} className="graph-box__reason">
          {line}
        </span>
      ))}
      <Handle
        type="source"
        position={Position.Right}
        className="node-handle node-handle--right"
        isConnectable={false}
      />
    </div>
  );
}

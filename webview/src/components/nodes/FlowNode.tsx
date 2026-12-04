// A node of the control flow (WP22) in the shape of its kind (buildControlFlow.ts, flowShapeOf()):
// a decision (condition, match, case) is a hexagon with pointed ends, a loop a box with a loop icon,
// entry, exits, returns, raises, breaks and continues are terminals with round ends, exception
// handlers and finally blocks boxes with a shield, and every other statement a plain box. A `with`
// statement is a plain box before its body, not a frame around it (owner decision of 2026-12-04,
// P1-077). The box shows what the builder measured: the label (an exit's localized name), the
// change symbol and the note on the base lines deleted at its place. The control flow runs down, so
// the box takes edges at the top and gives them at the bottom; ELK's route decides where an edge
// actually runs.
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { FLOW_NODE_KINDS } from '../../graph/aria';
import { changeOf, hasKind, propsOf } from '../../graph/documentIndex';
import type { FlowNode as FlowFlowNode } from '../../graph/toReactFlow';
import { ChangeMark, changeClass, classNames } from '../ChangeMark';
import { HandlerIcon, LoopIcon } from '../icons/KindIcon';

/** The points of a decision's hexagon in a box of the given size: pointed ends of half its height. */
export function decisionPoints(width: number, height: number): string {
  const inset = height / 2;
  const corners: readonly (readonly [number, number])[] = [
    [inset, 0.5],
    [width - inset, 0.5],
    [width - 0.5, inset],
    [width - inset, height - 0.5],
    [inset, height - 0.5],
    [0.5, inset],
  ];
  return corners.map(([x, y]) => `${String(x)},${String(y)}`).join(' ');
}

export function FlowNode({ data }: NodeProps<FlowFlowNode>) {
  const { node, shape, text, removed, width, height } = data.model;
  const change = changeOf(node);
  const unreachable = hasKind(node, ...FLOW_NODE_KINDS) && propsOf(node)?.unreachable === true;
  return (
    <div
      className={classNames(
        'flow-box',
        `flow-box--${shape}`,
        changeClass(change),
        hasKind(node, 'exit') && 'flow-box--exit',
        unreachable && 'is-unreachable',
      )}
      title={removed === undefined ? text : `${text}\n${removed}`}
    >
      <Handle
        type="target"
        position={Position.Top}
        className="node-handle node-handle--top"
        isConnectable={false}
      />
      {shape === 'decision' ? (
        <svg className="flow-box__frame" aria-hidden="true" focusable="false">
          <polygon points={decisionPoints(width, height)} />
        </svg>
      ) : null}
      <ChangeMark change={change} />
      {shape === 'loop' ? <LoopIcon className="icon--kind" /> : null}
      {shape === 'handler' ? <HandlerIcon className="icon--kind" /> : null}
      <span className="flow-box__label">{text}</span>
      {removed === undefined ? null : <span className="flow-box__removed">{removed}</span>}
      <Handle
        type="source"
        position={Position.Bottom}
        className="node-handle node-handle--bottom"
        isConnectable={false}
      />
    </div>
  );
}

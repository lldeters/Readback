// A module, package or external package of the module graph (WP22, spec 6.1). A module shows its
// dotted name with a page icon, the __init__.py of a package and a namespace package a folder (a
// dashed one for a namespace package), an external package an archive box. An external package is
// collapsed into one box at first (P1-083): its toggle lists the names behind its edges, at most
// MAX_EXTERNAL_NAMES of them and then how many more there are, and hides them again. In the nested
// module graph (a builder option, ADR 018) a package that contains other boxes is a frame with its
// name on top, and React Flow draws its members inside it. Every box has one target handle on the
// left and one source handle on the right; ELK's route decides where an edge actually runs.
import * as l10n from '@vscode/l10n';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import type { Node } from '../../../../src/shared/generated/graph';
import { externalGroupText } from '../../graph/aria';
import { changeOf, hasKind, propsOf } from '../../graph/documentIndex';
import { moreNamesText } from '../../graph/elk/buildModuleGraph';
import type { ModuleNode as ModuleFlowNode } from '../../graph/toReactFlow';
import { useGraphActions } from '../../views/graphActions';
import { ChangeMark, changeClass, classNames } from '../ChangeMark';
import { ChevronDownIcon, ChevronRightIcon, KindIcon } from '../icons/KindIcon';

/** The tooltip: the dotted name, then an external package's group. */
function tooltipOf(node: Node): string {
  if (hasKind(node, 'external')) {
    const group = propsOf(node)?.group;
    return typeof group === 'string' ? `${node.label}\n${externalGroupText(group)}` : node.label;
  }
  return node.label;
}

/** The button that lists or hides the names of an external package. */
function NamesToggle({ node, expanded }: { readonly node: Node; readonly expanded: boolean }) {
  const actions = useGraphActions();
  if (actions === undefined) {
    return null;
  }
  const text = expanded
    ? l10n.t('Hide the names imported from {name}', { name: node.label })
    : l10n.t('Show the names imported from {name}', { name: node.label });
  return (
    <button
      type="button"
      className="module-box__toggle"
      // One box is in the tab order (P1-115); the details pane lists the names.
      tabIndex={-1}
      aria-expanded={expanded}
      title={text}
      onClick={() => {
        if (expanded) {
          actions.collapse(node.id);
        } else {
          actions.expand(node.id);
        }
      }}
    >
      {expanded ? (
        <ChevronDownIcon className="icon--toggle" />
      ) : (
        <ChevronRightIcon className="icon--toggle" />
      )}
      <span className="visually-hidden">{text}</span>
    </button>
  );
}

export function ModuleNode({ data }: NodeProps<ModuleFlowNode>) {
  const { node, names, moreNames, expandable, container } = data.model;
  const change = changeOf(node);
  const expanded = names !== undefined;
  const handles = (
    <>
      <Handle
        type="target"
        position={Position.Left}
        className="node-handle node-handle--left"
        isConnectable={false}
      />
      <Handle
        type="source"
        position={Position.Right}
        className="node-handle node-handle--right"
        isConnectable={false}
      />
    </>
  );
  const title = (
    <div className="graph-box__line module-box__title">
      <ChangeMark change={change} keepSlot />
      <KindIcon node={node} className="icon--kind" />
      <span className="graph-box__label">{node.label}</span>
      {expandable ? <NamesToggle node={node} expanded={expanded} /> : null}
    </div>
  );
  if (container) {
    return (
      <div
        className={classNames('module-box', 'module-box--container', changeClass(change))}
        title={tooltipOf(node)}
      >
        {handles}
        {title}
      </div>
    );
  }
  return (
    <div
      className={classNames(
        'graph-box',
        'module-box',
        changeClass(change),
        expanded && 'module-box--expanded',
      )}
      title={tooltipOf(node)}
    >
      {handles}
      {title}
      {expanded ? (
        <ul className="module-box__names">
          {names.map((name, position) => (
            // The names of one package, which never change order.
            <li key={String(position)} className="module-box__name">
              {name}
            </li>
          ))}
          {moreNames === undefined ? null : (
            <li className="module-box__name module-box__more">{moreNamesText(moreNames)}</li>
          )}
        </ul>
      ) : null}
    </div>
  );
}

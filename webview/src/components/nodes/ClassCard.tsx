// A class of the class anatomy (WP21, spec 6.1): the header with name, bases and decorators, then
// the member rows in sections. Every row has a fixed height of ROW_HEIGHT and one handle per side
// whose id is the row's port id (P1-059), so edges dock at the row they belong to: attribute
// accesses on the left, calls and overrides on the right. The card's own handles come first, for
// the edges that end at the card. Sizes and texts come from the card model (buildClassAnatomy.ts,
// cardContent.ts); theme.css draws them with the same constants, so ELK's ports and the handles
// coincide.
import * as l10n from '@vscode/l10n';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useId, type MouseEvent } from 'react';
import { hiddenMembersText } from '../../graph/aria';
import {
  badgeText,
  basesText,
  decoratorsText,
  rowNote,
  type RowBadge,
} from '../../graph/cardContent';
import { changeOf } from '../../graph/documentIndex';
import type { CardRow, CardSection, ClassCardModel } from '../../graph/elk/layoutModel';
import type { ClassCardNode } from '../../graph/toReactFlow';
import { sectionTitle } from '../../l10n/facts';
import { useGraphActions } from '../../views/graphActions';
import { interactionClasses, useGraphInteraction } from '../../views/interaction';
import { Badge } from '../Badge';
import {
  ChangeMark,
  HiddenChangesMark,
  changeClass,
  classNames,
  slotHiddenChanges,
} from '../ChangeMark';
import { ContextIcon } from '../icons/BadgeIcons';
import { ClassIcon, KindIcon } from '../icons/KindIcon';

/** Rows deeper than this are indented like this depth (theme.css has a rule per depth). */
export const MAX_INDENT_DEPTH = 6;

/** The full text of a row, for its tooltip: everything the ellipsis may cut. */
function rowTitle(row: CardRow): string {
  const { content } = row;
  const note = rowNote(content);
  const text = `${content.name}${content.detail}`;
  return note === '' ? text : `${text}  ${note}`;
}

/**
 * The '+N' badge of a method whose nested functions are collapsed: a button that expands the
 * method when the page offers that (P1-110), else a plain badge.
 */
function HiddenBadge({
  row,
  badge,
}: {
  readonly row: CardRow;
  readonly badge: Extract<RowBadge, { readonly kind: 'hidden' }>;
}) {
  const actions = useGraphActions();
  if (actions === undefined) {
    return <Badge badge={badge} />;
  }
  const label = l10n.t('Show the members of {name}', { name: row.node.label });
  return (
    <button
      type="button"
      className="badge badge--hidden"
      // One box is in the tab order (P1-115); the details pane offers the same expand button.
      tabIndex={-1}
      title={label}
      onClick={() => {
        actions.expand(row.node.id);
      }}
    >
      <span className="badge__text" aria-hidden="true">
        {badgeText(badge)}
      </span>
      <span className="visually-hidden">{label}</span>
    </button>
  );
}

/** Whether a click landed on a control inside the row (the '+N' button). */
function onControl(target: EventTarget): boolean {
  return target instanceof Element && target.closest('button') !== null;
}

function MemberRow({ row }: { readonly row: CardRow }) {
  const { content } = row;
  const interaction = useGraphInteraction();
  // An inherited row stands for the base's member; its own row in the base's card shows changes.
  const change = row.inheritedFrom === undefined ? changeOf(row.node) : undefined;
  const hiddenChanges = slotHiddenChanges(change, row.changedInside);
  const note = rowNote(content);
  const member = row.node.id;
  // A click selects the member and shows it in the editor, not the card (the card's own click
  // would select the card); the keyboard reaches members through the details pane.
  const clicks =
    interaction === undefined
      ? {}
      : {
          onClick: (event: MouseEvent<HTMLDivElement>) => {
            if (onControl(event.target)) {
              return;
            }
            event.stopPropagation();
            interaction.select(member);
            interaction.open(member, false);
          },
          onDoubleClick: (event: MouseEvent<HTMLDivElement>) => {
            if (onControl(event.target)) {
              return;
            }
            event.stopPropagation();
            interaction.open(member, true);
          },
        };
  return (
    <div
      className={classNames(
        'class-card__row',
        changeClass(change),
        row.inheritedFrom !== undefined && 'is-inherited',
        interactionClasses(interaction, member),
      )}
      data-depth={Math.min(row.depth, MAX_INDENT_DEPTH)}
      title={rowTitle(row)}
      {...clicks}
    >
      <Handle
        id={row.ports.west}
        type="target"
        position={Position.Left}
        className="row-handle row-handle--west"
        isConnectable={false}
      />
      <Handle
        id={row.ports.west}
        type="source"
        position={Position.Left}
        className="row-handle row-handle--west"
        isConnectable={false}
      />
      {hiddenChanges === undefined ? (
        <ChangeMark change={change} keepSlot />
      ) : (
        <HiddenChangesMark count={hiddenChanges} />
      )}
      <KindIcon node={row.node} className="icon--kind" />
      <span className="class-card__text">
        <span className="class-card__member">{content.name}</span>
        {content.detail === '' ? null : (
          <span className="class-card__detail">{content.detail}</span>
        )}
        {note === '' ? null : <span className="class-card__note">{note}</span>}
      </span>
      {content.badges.map((badge, position) =>
        // Badges never move within a row, so their position is a stable key.
        badge.kind === 'hidden' ? (
          <HiddenBadge key={`${badge.kind}:${String(position)}`} row={row} badge={badge} />
        ) : (
          <Badge key={`${badge.kind}:${String(position)}`} badge={badge} />
        ),
      )}
      <Handle
        id={row.ports.east}
        type="target"
        position={Position.Right}
        className="row-handle row-handle--east"
        isConnectable={false}
      />
      <Handle
        id={row.ports.east}
        type="source"
        position={Position.Right}
        className="row-handle row-handle--east"
        isConnectable={false}
      />
    </div>
  );
}

function Section({ section }: { readonly section: CardSection }) {
  const titleId = useId();
  return (
    <div className="class-card__section" role="group" aria-labelledby={titleId}>
      <div className="class-card__section-title" id={titleId}>
        {sectionTitle(section.kind, section.group)}
      </div>
      {section.rows.map((row) => (
        <MemberRow key={row.key} row={row} />
      ))}
    </div>
  );
}

/** The summary row of a collapsed card, which expands it when the page offers that. */
function CollapsedRow({
  model,
  hidden,
}: {
  readonly model: ClassCardModel;
  readonly hidden: number;
}) {
  const actions = useGraphActions();
  const text = hiddenMembersText(hidden);
  return (
    <div className="class-card__row class-card__summary">
      {model.changedInside === undefined ? (
        <span className="change-mark" aria-hidden="true" />
      ) : (
        <HiddenChangesMark count={model.changedInside} />
      )}
      {actions === undefined ? (
        <span className="class-card__text">{text}</span>
      ) : (
        <button
          type="button"
          className="class-card__expand"
          // One box is in the tab order (P1-115); the details pane offers the same expand button.
          tabIndex={-1}
          title={l10n.t('Show the members of {name}', { name: model.node.label })}
          onClick={() => {
            actions.expand(model.id);
          }}
        >
          {text}
        </button>
      )}
    </div>
  );
}

export function ClassCard({ data }: NodeProps<ClassCardNode>) {
  const { model } = data;
  const change = changeOf(model.node);
  return (
    <div
      className={classNames(
        'class-card',
        changeClass(change),
        model.context && 'is-context',
        model.collapsed !== undefined && 'is-collapsed',
      )}
    >
      <Handle
        type="source"
        position={Position.Top}
        className="node-handle node-handle--top"
        isConnectable={false}
      />
      <Handle
        type="target"
        position={Position.Bottom}
        className="node-handle node-handle--bottom"
        isConnectable={false}
      />
      <div className="class-card__title">
        <ChangeMark change={change} keepSlot />
        <ClassIcon className="icon--kind" />
        <span className="class-card__name">{model.node.label}</span>
        {model.context ? (
          <span className="class-card__context" title={l10n.t('Defined in another file')}>
            <ContextIcon className="icon--badge" />
            <span className="visually-hidden">{l10n.t('Defined in another file')}</span>
          </span>
        ) : null}
        {model.notes.map((note) => (
          <span key={note} className="class-card__note">
            {note}
          </span>
        ))}
      </div>
      {model.bases.length === 0 ? null : (
        <div className="class-card__line class-card__bases" title={basesText(model.bases)}>
          <span className="visually-hidden">{l10n.t('Bases:')} </span>
          {basesText(model.bases)}
        </div>
      )}
      {model.decorators.length === 0 ? null : (
        <div
          className="class-card__line class-card__decorators"
          title={decoratorsText(model.decorators)}
        >
          {decoratorsText(model.decorators)}
        </div>
      )}
      {model.collapsed === undefined ? (
        model.sections.map((section) => (
          <Section key={`${section.kind}:${section.group ?? ''}`} section={section} />
        ))
      ) : (
        <CollapsedRow model={model} hidden={model.collapsed} />
      )}
    </div>
  );
}

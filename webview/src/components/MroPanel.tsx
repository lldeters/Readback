// The method resolution order of a class (WP21, P1-062): the classes in the order Python searches
// them for an attribute, from the class itself to object. Classes of other workspace files, classes
// outside the workspace and bases that cannot be resolved are marked; when the bases allow no
// consistent order, the list ends where C3 stopped and the conflict is explained.
import * as l10n from '@vscode/l10n';
import { useId } from 'react';
import { mroOf, type MroEntry } from '../graph/classDetails';
import type { DocumentIndex, NodeOfKind } from '../graph/documentIndex';
import { diagnosticText } from '../l10n/diagnostics';
import { unresolvedReasonText } from '../l10n/unresolvedReasons';

export interface MroPanelProps {
  readonly classNode: NodeOfKind<'class'>;
  readonly index: DocumentIndex;
}

function entryNote(entry: MroEntry): string | undefined {
  switch (entry.kind) {
    case 'self':
      return l10n.t('this class');
    case 'context':
      return l10n.t('defined in another file');
    case 'external':
      return l10n.t('outside the workspace');
    case 'cut':
      return l10n.t('outside the workspace, or left out of the cut-off graph');
    case 'unresolved':
      return entry.node === undefined
        ? l10n.t('unresolved')
        : l10n.t('unresolved: {reason}', { reason: unresolvedReasonText(entry.node) });
    case 'class':
      return undefined;
  }
}

export function MroPanel({ classNode, index }: MroPanelProps) {
  const headingId = useId();
  const { entries, conflict } = mroOf(classNode, index);
  return (
    <section className="mro-panel details__section" aria-labelledby={headingId}>
      <h3 className="details__heading" id={headingId}>
        {l10n.t('Method resolution order')}
      </h3>
      {entries.length === 0 ? (
        <p className="details__empty">
          {l10n.t('No method resolution order is available for this class.')}
        </p>
      ) : (
        <ol className="mro-panel__list">
          {entries.map((entry) => {
            const note = entryNote(entry);
            return (
              <li key={entry.id} className={`mro-panel__entry mro-panel__entry--${entry.kind}`}>
                <span className="mro-panel__name">{entry.label}</span>
                {note === undefined ? null : <span className="mro-panel__note">{note}</span>}
              </li>
            );
          })}
        </ol>
      )}
      {conflict ? (
        <p className="mro-panel__conflict" role="note">
          {diagnosticText({
            code: 'mro-conflict',
            args: { className: classNode.label },
            message: `The bases of ${classNode.label} allow no consistent method resolution order.`,
          })}{' '}
          {l10n.t('The order above ends where the conflict stops it.')}
        </p>
      ) : null}
    </section>
  );
}

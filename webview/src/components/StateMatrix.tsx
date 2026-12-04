// The state matrix of a class (WP21, P1-064 to P1-066): a table of its methods and properties
// (rows) × its attributes (columns) with R, W or RW in the cells, mutations counting as W. Row and
// column headers are <th> with their scope, so screen readers announce both for every cell, and a
// cell's letters come with their meaning as visually hidden text. A class whose members fall into
// more than one independent group gets the hint "This class consists of N independent parts";
// methods that do not use self are marked.
import * as l10n from '@vscode/l10n';
import { useId } from 'react';
import {
  independentParts,
  stateMatrixOf,
  type MatrixCell,
  type MatrixLine,
} from '../graph/classDetails';
import type { DocumentIndex, NodeOfKind } from '../graph/documentIndex';
import { stateAccessText } from '../l10n/facts';
import { Badge } from './Badge';
import { ChangeMark, changeClass, classNames } from './ChangeMark';

export interface StateMatrixProps {
  readonly classNode: NodeOfKind<'class'>;
  readonly index: DocumentIndex;
}

function LineHeader({ line, scope }: { readonly line: MatrixLine; readonly scope: 'row' | 'col' }) {
  return (
    <th scope={scope} className={classNames('state-matrix__header', changeClass(line.change))}>
      <ChangeMark change={line.change} />
      <span className="state-matrix__name">{line.label}</span>
      {line.owner === undefined ? null : (
        <span className="state-matrix__owner">{l10n.t('from {name}', { name: line.owner })}</span>
      )}
      {line.selfUnused ? <Badge badge={{ kind: 'selfUnused' }} /> : null}
    </th>
  );
}

function Cell({ cell }: { readonly cell: MatrixCell | undefined }) {
  if (cell === undefined) {
    return <td className="state-matrix__cell" />;
  }
  return (
    <td
      className={classNames(
        'state-matrix__cell',
        `state-matrix__cell--${cell.access}`,
        changeClass(cell.change),
      )}
      title={stateAccessText(cell.access)}
    >
      <ChangeMark change={cell.change} />
      <span aria-hidden="true">{cell.access}</span>
      <span className="visually-hidden">{stateAccessText(cell.access)}</span>
    </td>
  );
}

export function StateMatrix({ classNode, index }: StateMatrixProps) {
  const headingId = useId();
  const matrix = stateMatrixOf(classNode, index);
  const parts = independentParts(classNode, index);
  let body;
  if (matrix === undefined) {
    body = (
      <p className="details__empty">{l10n.t('No state matrix is available for this class.')}</p>
    );
  } else if (matrix.columns.length === 0) {
    body = <p className="details__empty">{l10n.t('This class has no attributes.')}</p>;
  } else if (matrix.rows.length === 0) {
    body = <p className="details__empty">{l10n.t('This class has no methods or properties.')}</p>;
  } else {
    body = (
      // The table may be wider than the pane; the region scrolls and takes the keyboard focus.
      <div className="state-matrix__scroll" role="region" aria-labelledby={headingId} tabIndex={0}>
        <table className="state-matrix__table">
          <caption className="visually-hidden">
            {l10n.t('Attribute accesses of {name}', { name: classNode.label })}
          </caption>
          <thead>
            <tr>
              <td className="state-matrix__corner" />
              {matrix.columns.map((column) => (
                <LineHeader key={column.id} line={column} scope="col" />
              ))}
            </tr>
          </thead>
          <tbody>
            {matrix.rows.map((row) => (
              <tr key={row.id}>
                <LineHeader line={row} scope="row" />
                {matrix.columns.map((column) => (
                  <Cell key={column.id} cell={matrix.cells.get(row.id)?.get(column.id)} />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <section className="state-matrix details__section" aria-labelledby={headingId}>
      <h3 className="details__heading" id={headingId}>
        {l10n.t('State matrix')}
      </h3>
      {parts.length === 0 ? null : (
        <div className="state-matrix__parts" role="note">
          <p>
            {l10n.t('This class consists of {count} independent parts.', {
              count: String(parts.length),
            })}
          </p>
          <ol>
            {parts.map((part) => (
              <li key={part.join('\u0000')}>{part.join(', ')}</li>
            ))}
          </ol>
        </div>
      )}
      {body}
      {matrix !== undefined && matrix.rows.length > 0 && matrix.columns.length > 0 ? (
        <p className="state-matrix__legend">
          {l10n.t('R reads, W writes (changing an attribute in place counts as writing), RW both.')}
        </p>
      ) : null}
    </section>
  );
}

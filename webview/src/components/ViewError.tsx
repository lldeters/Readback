import * as l10n from '@vscode/l10n';

export interface ViewErrorProps {
  /** tooLarge: the graph is too large for ELK to lay out (ADR 018). */
  readonly reason?: 'tooLarge';
}

/** Replaces the view when it cannot start or has crashed; the details go to the host's log. */
export function ViewError({ reason }: ViewErrorProps) {
  if (reason === 'tooLarge') {
    return (
      <div className="view-error" role="alert">
        <p>{l10n.t('This graph is too large to lay out.')}</p>
        <p>{l10n.t('Lower the setting hearback.graph.maxNodes to show a smaller part of it.')}</p>
      </div>
    );
  }
  return (
    <div className="view-error" role="alert">
      <p>{l10n.t('Hearback could not display this view. See the Hearback log for details.')}</p>
    </div>
  );
}

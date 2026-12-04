// A badge on a class-card row or in the state matrix (WP21): async, property accessors, self-unused,
// an attribute assigned outside the initializer, side effects by category with their confidence,
// complexity, hidden nested functions and change notes. Badges use neutral colors only (P1-088):
// complexity and side effects describe the code, they do not judge it. The visible text is short
// (Python's own words or a number); the full meaning is the title and, for screen readers, a
// visually hidden text.
import * as l10n from '@vscode/l10n';
import { badgeText, type RowBadge } from '../graph/cardContent';
import { hiddenMembersText } from '../graph/aria';
import { accessorText, factConfidenceText, sideEffectCategoryText } from '../l10n/facts';
import { sideEffectRuleText } from '../l10n/sideEffectRules';
import { ComplexityIcon, EffectIcon, OutsideInitIcon } from './icons/BadgeIcons';

/** What a badge means, in the display language. */
export function badgeDescription(badge: RowBadge): string {
  switch (badge.kind) {
    case 'changeNote':
      return badge.text;
    case 'async':
      return l10n.t('Asynchronous (async def)');
    case 'accessor':
      return badge.signature === undefined
        ? accessorText(badge.accessor)
        : l10n.t('{accessor} {signature}', {
            accessor: accessorText(badge.accessor),
            signature: badge.signature,
          });
    case 'selfUnused':
      return l10n.t('Does not use self');
    case 'outsideInit':
      return badge.method === undefined
        ? l10n.t('First assigned outside the initializer')
        : l10n.t('First assigned outside the initializer, in {method}', { method: badge.method });
    case 'effect': {
      const details = badge.effects
        .map((effect) =>
          typeof effect.detail === 'string'
            ? effect.detail
            : sideEffectRuleText(
                effect.rule,
                typeof effect.description === 'string' ? effect.description : undefined,
              ),
        )
        .filter((detail): detail is string => typeof detail === 'string' && detail !== '');
      const summary = l10n.t('Side effect: {category}, {confidence}', {
        category: sideEffectCategoryText(badge.category),
        confidence: factConfidenceText(badge.confidence),
      });
      return details.length === 0 ? summary : `${summary}: ${[...new Set(details)].join(', ')}`;
    }
    case 'complexity':
      return l10n.t('Cyclomatic complexity {complexity}, nesting depth {nesting}', {
        complexity: String(badge.complexity),
        nesting: String(badge.nesting),
      });
    case 'hidden':
      return hiddenMembersText(badge.count);
  }
}

function BadgeIcon({ badge }: { readonly badge: RowBadge }) {
  switch (badge.kind) {
    case 'effect':
      return <EffectIcon category={badge.category} className="icon--badge" />;
    case 'complexity':
      return <ComplexityIcon className="icon--badge" />;
    case 'outsideInit':
      return <OutsideInitIcon className="icon--badge" />;
    default:
      return null;
  }
}

export function Badge({ badge }: { readonly badge: RowBadge }) {
  const text = badgeText(badge);
  const description = badgeDescription(badge);
  const classes = ['badge', `badge--${badge.kind}`];
  if (badge.kind === 'effect') {
    // Inferred side effects get a dashed outline, like inferred edges.
    classes.push(`badge--${badge.confidence}`, `badge--effect-${badge.category}`);
  }
  if (badge.kind === 'changeNote') {
    // The note is its own description.
    return (
      <span className={classes.join(' ')} title={description}>
        {text}
      </span>
    );
  }
  return (
    <span className={classes.join(' ')} title={description}>
      <BadgeIcon badge={badge} />
      {text === '' ? null : (
        <span className="badge__text" aria-hidden="true">
          {text}
        </span>
      )}
      <span className="visually-hidden">{description}</span>
    </span>
  );
}

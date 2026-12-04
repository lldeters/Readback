// The webview's texts for every UnresolvedReasonCode (D24): why a call, base or attribute could not
// be resolved, shown on unresolved nodes and in their aria labels. The host keeps the same texts
// (src/views/diagnosticText.ts); test/repo/l10nCodes.test.ts checks both tables.
import * as l10n from '@vscode/l10n';
import type { UnresolvedArgsByCode } from '../../../src/shared/generated/graph';
import type { NodeOfKind } from '../graph/documentIndex';
import { propsOf } from '../graph/documentIndex';
import { localized, stringArg, type Texts } from '../../../src/shared/localized';

const UNRESOLVED_REASONS: Texts<UnresolvedArgsByCode> = {
  'dynamic-call': ({ function: lookup }) =>
    l10n.t('The target is looked up at run time with {function}.', {
      function: stringArg(lookup, 'function'),
    }),
  'subscript-call': () => l10n.t('The target is the result of a subscript.'),
  'local-value': ({ name }) =>
    l10n.t('The target is the local value {name}, which is only known at run time.', {
      name: stringArg(name, 'name'),
    }),
  'unknown-receiver-type': ({ receiver, method }) =>
    l10n.t('The type of {receiver} is unknown, so {method}() cannot be resolved.', {
      receiver: stringArg(receiver, 'receiver'),
      method: stringArg(method, 'method'),
    }),
  'type-resolution-off': ({ receiver, method }) =>
    l10n.t(
      '{receiver}.{method}() needs type-aware resolution, which is turned off (hearback.engine.useJedi).',
      { receiver: stringArg(receiver, 'receiver'), method: stringArg(method, 'method') },
    ),
  'type-resolution-skipped': ({ receiver, method }) =>
    l10n.t('Type-aware resolution did not examine {receiver}.{method}().', {
      receiver: stringArg(receiver, 'receiver'),
      method: stringArg(method, 'method'),
    }),
  'external-base': ({ base, name }) =>
    l10n.t('The lookup of {name} reached the base class {base} outside the workspace.', {
      base: stringArg(base, 'base'),
      name: stringArg(name, 'name'),
    }),
  'never-assigned': ({ attribute }) =>
    l10n.t('The attribute {attribute} is never assigned in the class hierarchy.', {
      attribute: stringArg(attribute, 'attribute'),
    }),
  'undefined-name': ({ name, module }) =>
    module === undefined
      ? l10n.t('No scope, import or builtin defines {name}.', { name: stringArg(name, 'name') })
      : l10n.t('The module {module} does not define {name}.', {
          module: stringArg(module, 'module'),
          name: stringArg(name, 'name'),
        }),
  'computed-import': () => l10n.t('The module name is computed at run time.'),
  'module-not-found': ({ module }) =>
    l10n.t('No workspace file provides the module {module}.', {
      module: stringArg(module, 'module'),
    }),
  'module-unavailable': ({ module, name }) =>
    l10n.t('The module {module} could not be read or parsed, so {name} cannot be resolved.', {
      module: stringArg(module, 'module'),
      name: stringArg(name, 'name'),
    }),
  'computed-class': () => l10n.t('The class depends on a value computed at run time.'),
};

/**
 * Why an unresolved node could not be resolved, in the display language; Node.reason (the
 * engine's English text) when its props do not fit, and the label when it has no reason either.
 */
export function unresolvedReasonText(node: NodeOfKind<'unresolved'>): string {
  const fallback = typeof node.reason === 'string' ? node.reason : node.label;
  const props = propsOf(node);
  return props === undefined
    ? fallback
    : localized(UNRESOLVED_REASONS, props.reasonCode, props.args, fallback);
}

// The webview's names for the facts that class cards and the state matrix show (WP21): side-effect
// categories, the confidence of a fact, property accessors, the sections of a card with the method
// groups, and the accesses of the state matrix. The tables are typed by the schema's enums, so a
// value the schema adds or renames fails the typecheck, and test/repo/l10nCodes.test.ts checks
// that each table of a schema enum covers exactly its values and is translated.
import * as l10n from '@vscode/l10n';
import type {
  AccessorKind,
  FactConfidence,
  MethodGroup,
  SideEffectCategory,
  StateAccess,
} from '../../../src/shared/generated/graph';
import type { CardSectionKind } from '../graph/elk/layoutModel';

const SIDE_EFFECT_CATEGORIES: Readonly<Record<SideEffectCategory, () => string>> = {
  output: () => l10n.t('Console output'),
  logging: () => l10n.t('Logging'),
  file: () => l10n.t('File system'),
  network: () => l10n.t('Network'),
  subprocess: () => l10n.t('Child processes'),
  database: () => l10n.t('Database'),
  write: () => l10n.t('Writes through write()'),
  environment: () => l10n.t('Process environment'),
  'global-state': () => l10n.t('Global state'),
  'argument-mutation': () => l10n.t('Changes an argument'),
};

const FACT_CONFIDENCES: Readonly<Record<FactConfidence, () => string>> = {
  certain: () => l10n.t('certain'),
  inferred: () => l10n.t('inferred'),
};

const ACCESSOR_KINDS: Readonly<Record<AccessorKind, () => string>> = {
  get: () => l10n.t('Getter'),
  set: () => l10n.t('Setter'),
  delete: () => l10n.t('Deleter'),
};

const METHOD_GROUPS: Readonly<Record<MethodGroup, () => string>> = {
  public: () => l10n.t('Public methods'),
  private: () => l10n.t('Private methods'),
  dunder: () => l10n.t('Dunder methods'),
  static: () => l10n.t('Static methods'),
  class: () => l10n.t('Class methods'),
  abstract: () => l10n.t('Abstract methods'),
};

const SECTIONS: Readonly<Record<Exclude<CardSectionKind, 'methods'>, () => string>> = {
  classAttributes: () => l10n.t('Class attributes'),
  instanceAttributes: () => l10n.t('Instance attributes'),
  inherited: () => l10n.t('Inherited'),
  properties: () => l10n.t('Properties'),
};

const STATE_ACCESSES: Readonly<Record<StateAccess, () => string>> = {
  R: () => l10n.t('reads'),
  W: () => l10n.t('writes'),
  RW: () => l10n.t('reads and writes'),
};

function lookup<Key extends string>(
  table: Readonly<Record<Key, () => string>>,
  key: string,
): string | undefined {
  return Object.hasOwn(table, key) ? table[key as Key]() : undefined;
}

/** The name of a side-effect category; the category itself for one this page does not know. */
export function sideEffectCategoryText(category: string): string {
  return lookup(SIDE_EFFECT_CATEGORIES, category) ?? category;
}

export function factConfidenceText(confidence: string): string {
  return lookup(FACT_CONFIDENCES, confidence) ?? confidence;
}

export function accessorText(accessor: string): string {
  return lookup(ACCESSOR_KINDS, accessor) ?? accessor;
}

/** The title of a card section; a methods section is named by its group. */
export function sectionTitle(kind: CardSectionKind, group: MethodGroup | undefined): string {
  if (kind === 'methods') {
    return lookup(METHOD_GROUPS, group ?? 'public') ?? group ?? kind;
  }
  return SECTIONS[kind]();
}

/** What an access of the state matrix means, for screen readers and tooltips. */
export function stateAccessText(access: string): string {
  return lookup(STATE_ACCESSES, access) ?? access;
}

// Values from git.d.ts, the API of the built-in Git extension (release/1.105). Under
// isolatedModules and verbatimModuleSyntax an ambient const enum cannot be read at run time
// (TS2748), so Hearback keeps its own copy of the members it compares with. The annotation makes
// TypeScript check every member and value against git.d.ts, and gitConstants.test.ts pins the
// values against the file's text once more.
import type { RefType as GitRefType, Status as GitStatus } from './git';

/** The built-in Git extension; Hearback acquires it lazily and never depends on it (D07). */
export const GIT_EXTENSION_ID = 'vscode.git';
/** The only API version that GitExtension.getAPI accepts. */
export const GIT_API_VERSION = 1;

/** The members of an ambient const enum as a plain object, each typed as its member. */
type EnumObject<Enum> = { readonly [Member in keyof Enum]: Enum[Member] };

/** Change.status: the index, working-tree and merge (conflict) states of a file. */
// The enum itself cannot be read at run time; TypeScript checks every value below against it.
// eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
export const Status: EnumObject<typeof GitStatus> = Object.freeze({
  INDEX_MODIFIED: 0,
  INDEX_ADDED: 1,
  INDEX_DELETED: 2,
  INDEX_RENAMED: 3,
  INDEX_COPIED: 4,

  MODIFIED: 5,
  DELETED: 6,
  UNTRACKED: 7,
  IGNORED: 8,
  INTENT_TO_ADD: 9,
  INTENT_TO_RENAME: 10,
  TYPE_CHANGED: 11,

  ADDED_BY_US: 12,
  ADDED_BY_THEM: 13,
  DELETED_BY_US: 14,
  DELETED_BY_THEM: 15,
  BOTH_ADDED: 16,
  BOTH_DELETED: 17,
  BOTH_MODIFIED: 18,
});

/** Ref.type: a local branch, a remote branch or a tag. */
// eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
export const RefType: EnumObject<typeof GitRefType> = Object.freeze({
  Head: 0,
  RemoteHead: 1,
  Tag: 2,
});

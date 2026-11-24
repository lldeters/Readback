import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHANGE_SETTINGS,
  DIFF_BASE_KEY,
  MAIN_BRANCH_KEY,
  readChangeSettings,
} from './settings';

function from(values: Record<string, unknown>) {
  return readChangeSettings((key) => values[key]);
}

describe('readChangeSettings', () => {
  it('returns the manifest defaults for missing values', () => {
    expect(from({})).toEqual(DEFAULT_CHANGE_SETTINGS);
    expect(DEFAULT_CHANGE_SETTINGS).toEqual({ base: 'HEAD', mainBranch: '' });
  });

  it('reads mergeBase and the main branch as written', () => {
    expect(from({ [DIFF_BASE_KEY]: 'mergeBase', [MAIN_BRANCH_KEY]: 'origin/main' })).toEqual({
      base: 'mergeBase',
      mainBranch: 'origin/main',
    });
    // Not trimmed: the validation sees the value the manifest pattern sees.
    expect(from({ [MAIN_BRANCH_KEY]: ' main' }).mainBranch).toBe(' main');
  });

  it('falls back to HEAD and detection for unknown or mistyped values', () => {
    expect(from({ [DIFF_BASE_KEY]: 'mergebase', [MAIN_BRANCH_KEY]: 42 })).toEqual({
      base: 'HEAD',
      mainBranch: '',
    });
    expect(from({ [DIFF_BASE_KEY]: ['mergeBase'] }).base).toBe('HEAD');
  });
});

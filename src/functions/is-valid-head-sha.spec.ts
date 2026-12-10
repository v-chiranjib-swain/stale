import {describe, expect, test} from '@jest/globals';
import {isValidHeadSha} from './is-valid-head-sha.js';

describe('isValidHeadSha', (): void => {
  test.each(['a'.repeat(40), 'A'.repeat(40), 'b'.repeat(64)])(
    'accepts a hexadecimal head SHA',
    sha => {
      expect(isValidHeadSha(sha)).toBe(true);
    }
  );

  test.each([undefined, null, '', 'a'.repeat(39), 'g'.repeat(40), 42])(
    'rejects invalid head state',
    value => {
      expect(isValidHeadSha(value)).toBe(false);
    }
  );
});

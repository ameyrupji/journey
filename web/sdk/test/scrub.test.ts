import { describe, expect, it } from 'vitest';
import { scrubAttrs, scrubUrl, truncate } from '../src/scrub';

describe('scrubUrl', () => {
  const base = 'https://app.example.com/home';
  it('drops query string and fragment for same-origin urls', () => {
    expect(scrubUrl('/claims/42?patient=9&ssn=1#top', base)).toBe('/claims/42');
    expect(scrubUrl('https://app.example.com/a/b?x=1', base)).toBe('/a/b');
  });
  it('keeps origin for cross-origin urls but still drops the query', () => {
    expect(scrubUrl('https://api.other.com/v1/x?token=abc', base)).toBe('https://api.other.com/v1/x');
  });
  it('handles junk input without throwing', () => {
    expect(scrubUrl('::::?secret=1', base)).not.toContain('secret');
  });
});

describe('scrubAttrs', () => {
  it('scrubs url-like keys only', () => {
    const out = scrubAttrs({ url: 'https://x.com/p?a=1', path: '/p?b=2', note: '/p?keep=1', status: 200 });
    expect(out).toEqual({ url: 'https://x.com/p', path: '/p', note: '/p?keep=1', status: 200 });
  });
  it('passes undefined through', () => expect(scrubAttrs(undefined)).toBeUndefined());
});

describe('truncate', () => {
  it('truncates long strings', () => expect(truncate('abcdef', 3)).toBe('abc…'));
  it('leaves short strings', () => expect(truncate('abc', 3)).toBe('abc'));
});

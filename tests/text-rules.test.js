import { describe, expect, it } from 'vitest';
import { DEFAULT_TEXT_RULES, loadTextRules, preprocessText, textRuleError } from '../src/text-rules.js';

const rule = (pattern, replacement, flags = 'g') => ({ name: 'Test', enabled: true, pattern, replacement, flags });

describe('speech text rules', () => {
  it('removes every Unicode 17 quotation mark and ornament, plus legacy backticks, retaining UTF-16 origins', () => {
    // Explicit fixture independent of the implementation's Unicode property escape.
    const quotes = '\u0022\u0027\u00ab\u00bb\u2018\u2019\u201a\u201b\u201c\u201d\u201e\u201f' +
      '\u2039\u203a\u2e42\u300c\u300d\u300e\u300f\u301d\u301e\u301f\ufe41\ufe42\ufe43\ufe44' +
      '\uff02\uff07\uff62\uff63\u275b\u275c\u275d\u275e\u275f\u2760\u276e\u276f' +
      '\u{1f676}\u{1f677}\u{1f678}`';
    expect([...quotes]).toHaveLength(42);
    for (const quote of quotes) {
      const result = preprocessText(`${quote}🌍café${quote} next`, []);
      const n = quote.length;
      expect(result).toEqual({
        text: '🌍café next',
        sourceOffsets: [n, n + 1, n + 2, n + 3, n + 4, n + 5,
          2 * n + 6, 2 * n + 7, 2 * n + 8, 2 * n + 9, 2 * n + 10],
      });
    }
    expect(preprocessText(quotes, [])).toEqual({ text: '', sourceOffsets: [] });
    expect(preprocessText('', [])).toEqual({ text: '', sourceOffsets: [] });
  });

  it('strips apostrophes inside words and quote variants without erasing meaningful lookalikes', () => {
    expect(preprocessText('“\ufe00don’t”\ufe01 l\'été ＂yes＂', []).text).toBe('dont lété yes');
    const text = '5′ 10″ 2‴ x⁗ ʹ ʺ ʻokina ʼ ʽ ˮ ´ e\u0301 ― — ⟨x⟩ ⸂text⸃ א׳ א״ ߴߵ 🌍 ✈️';
    expect(preprocessText(text, [])).toEqual({
      text, sourceOffsets: Array.from({ length: text.length }, (_, index) => index),
    });
  });

  it('composes quote removal with reordered captures, generated literals and unmapped insertions', () => {
    const result = preprocessText('“Ada” «Bo»', [
      rule('“(Ada)” «(Bo)»', '❝$2❞ "$1"'),
      rule('^', '“Note” '),
    ]);
    expect(result).toEqual({
      text: 'Note Bo Ada',
      sourceOffsets: [null, null, null, null, null, 7, 8, 0, 1, 2, 3],
    });
  });

  it('cleans typography without expanding language-specific words or removing content', () => {
    const result = preprocessText('A\u00a0co\u00adoperative.\n\tDr. Müller paid €3.14 [12].', DEFAULT_TEXT_RULES);
    expect(result.text).toBe('A cooperative. Dr. Müller paid €3.14 [12].');
    expect(result.sourceOffsets[result.text.indexOf('Müller')]).toBe(21);
  });

  it('applies rules in order, respects flags and disabled rules, and maps expansions and deletions', () => {
    const result = preprocessText('Dr. Ada [12] met DR. Bo.', [
      rule('\\bDr\\.', 'Doctor', 'gi'),
      rule('Doctor', 'Medical doctor', ''),
      rule('\\[\\d+\\] *', ''),
      { ...rule('Ada', 'wrong'), enabled: false },
    ]);
    expect(result.text).toBe('Medical doctor Ada met Doctor Bo.');
    expect(result.sourceOffsets.slice(0, 14)).toEqual(Array(14).fill(0));
    expect(result.sourceOffsets[result.text.indexOf('Ada')]).toBe(4);
    expect(result.sourceOffsets[result.text.indexOf('met')]).toBe(13);
    expect(result.sourceOffsets[result.text.indexOf('Bo')]).toBe(21);
  });

  it('retains capture origins even when reordered by a second rule', () => {
    const result = preprocessText('red blue!', [
      rule('(?<first>red) (blue)', '$2 $<first> $$ $&'),
      rule('blue', 'azure', ''),
    ]);
    expect(result.text).toBe('azure red $ red blue!');
    expect(result.sourceOffsets.slice(0, 5)).toEqual([4, 4, 4, 4, 4]);
    expect(result.sourceOffsets.slice(6, 9)).toEqual([0, 1, 2]);
    expect(result.sourceOffsets.slice(12)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it.each([
    ['(?<=x)(a)', '$1-$10-$2', 'g', 'xaa', 'xa-a0-$2a'],
    ['(a)?b', '$1$<missing>', 'g', 'b', '$<missing>'],
    ['(?<a>a)?b', '$1$<missing>', 'g', 'b', ''],
    ['b', "$`-$&-$'", '', 'abc', 'aa-b-cc'],
    ['(?=.)', '+', 'gu', '🌍a', '+🌍+a'],
  ])('expands JavaScript replacement tokens for %s', (pattern, replacement, flags, text, expected) => {
    expect(preprocessText(text, [rule(pattern, replacement, flags)]).text).toBe(expected);
  });

  it('does not map zero-width insertions to an unrelated page word', () => {
    expect(preprocessText('Hi', [rule('^', 'Note: ')])).toEqual({
      text: 'Note: Hi', sourceOffsets: [null, null, null, null, null, null, 0, 1],
    });
  });

  it('rejects invalid regexes, empty patterns and unsupported flags without breaking speech', () => {
    for (const invalid of [rule('[', ''), rule('', ''), rule('a', '', 'gg'), rule('a', '', 'y')]) {
      expect(textRuleError(invalid)).not.toBe('');
      expect(preprocessText('abc', [invalid, rule('b', 'B')]).text).toBe('aBc');
    }
  });

  it('uses defaults only when no list was saved, preserving an intentionally empty list', async () => {
    const missing = await loadTextRules({ get: async () => ({}) });
    expect(preprocessText('a\u00a0b', missing).text).toBe('a b');
    const empty = await loadTextRules({ get: async () => ({ 'pocket-speechify-text-rules': [] }) });
    expect(preprocessText('a\u00a0b', empty).text).toBe('a\u00a0b');
  });
});

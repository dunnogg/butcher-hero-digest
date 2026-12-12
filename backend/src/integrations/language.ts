import { detectAll } from 'tinyld/heavy';

const sentences = new Intl.Segmenter('ru', { granularity: 'sentence' });
const quotedName = '\uFFFC';
const wordPattern = /[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*|[:;,–—\uFFFC]/gu;
const cyrillic = /^\p{Script=Cyrillic}[\p{Script=Cyrillic}\p{M}]*$/u;
const russianAlphabet = /^[а-яё]+$/iu;
const phraseBoundary = /^[:;,–—\uFFFC]$/u;

// Function words commonly join parts of names. Finite auxiliaries are stronger evidence of a clause.
const englishConnector = /^(?:a|an|the|of|for|in|on|at|to|with|by|from|and|or|n|us)$/iu;
const englishAuxiliary = /^(?:am|is|are|was|were|has|have|had|does|did|can|could|will|would|must|should)$/iu;
const titleWord = /^(?:\p{Lu}[\p{Ll}\p{M}'’]+|[A-Z]{1,4})$/u;

function looksLikeName(words: string[]): boolean {
  return words.every((word, index) => {
    if (index && englishConnector.test(word) && word.toLowerCase() !== 'us') return word === word.toLowerCase();
    return titleWord.test(word);
  });
}

function prose(text: string): string {
  return text.normalize('NFC')
    // Keep trailing punctuation for the sentence segmenter.
    .replace(/https?:\/\/[^\s<>"'«»“”]+/giu, url => ` ${url.match(/[.!?,;:]+$/u)?.[0] ?? ''}`)
    .replace(/`[^`\s]+`|\b[a-z][a-z\d]*(?:_[a-z\d]+)+\b|\b[a-z]+\d+[a-z\d]*\b/giu, ' ')
    .replace(/\b(?:(?:[a-z]\.){2,}|vs\.)/giu, abbreviation => abbreviation.replaceAll('.', ''))
    .replace(/«[^»\r\n]+»|“[^”\r\n]+”|"[^"\r\n]+"|\([^()\r\n]+\)/gu, quoted => {
      const inner = quoted.slice(1, -1);
      const words = (inner.match(wordPattern) ?? []).filter(word => !phraseBoundary.test(word));
      const cyrillicWords = words.filter(word => cyrillic.test(word));
      if (cyrillicWords.length && cyrillicWords.every(word => russianAlphabet.test(word))) return quoted;
      const personalSpeech = /^(?:i|we|you)(?:$|['’])/iu.test(words[0] ?? '');
      const shortLabel = !cyrillicWords.length && words.length <= 3 && !personalSpeech
        && !words.some(word => englishAuxiliary.test(word));
      if (inner.length <= 80 && !/[.!?…]/u.test(inner) && (shortLabel || looksLikeName(words))) return ` ${quotedName} `;
      // Evaluate a quotation with prose separately from its Russian attribution.
      return `\n${inner}\n`;
    });
}

function isRussianCyrillic(words: string[]): boolean {
  if (!words.some(word => word.length > 1)) return false;
  if (!words.every(word => russianAlphabet.test(word))) return false;
  const [best, ...alternatives] = detectAll(words.join(' '));
  if (!best) return false;
  if (best.lang === 'ru') {
    // On shared Cyrillic spelling, a cluster of close South Slavic readings can outweigh the top label.
    const southSlavic = alternatives.filter(result => ['bg', 'mk', 'sr'].includes(result.lang)
      && result.accuracy >= best.accuracy * 0.87);
    return words.length < 5 || southSlavic.length < 3;
  }

  // A short phrase can rank two related languages very closely. For longer text, use the top result.
  const russian = alternatives.find(result => result.lang === 'ru');
  if (words.length === 1 && words[0].length === 2) return russian !== undefined;
  const nearTie = words.length <= 2 ? 0.85 : 0.95;
  return words.length <= 4 && russian !== undefined && russian.accuracy >= best.accuracy * nearTie;
}

function isForeignClause(words: string[]): boolean {
  const contentWords = words.filter(word => !englishConnector.test(word));
  return contentWords.length >= 5 || words.slice(1, -1).some(word => englishAuxiliary.test(word));
}

function hasForeignProse(tokens: string[], cyrillicWords: string[]): boolean {
  const foreignPhrases: string[][] = [];
  let phrase: string[] = [];
  for (const token of tokens) {
    if (cyrillic.test(token) || phraseBoundary.test(token)) {
      if (phrase.length) foreignPhrases.push(phrase);
      phrase = [];
    } else {
      phrase.push(token);
    }
  }
  if (phrase.length) foreignPhrases.push(phrase);
  if (foreignPhrases.some(isForeignClause)) return true;
  if (!foreignPhrases.length) return false;
  const lowercase = foreignPhrases.flat().filter(word => /^\p{Ll}+$/u.test(word) && !englishConnector.test(word));
  if (lowercase.length > cyrillicWords.length) return true;
  if (cyrillicWords.length > 2) return false;

  const words = tokens.filter(token => !phraseBoundary.test(token));
  if (cyrillicWords.length === 1 && words.length >= 4
    && !cyrillic.test(words[0]) && !cyrillic.test(words[words.length - 1])) return true;

  // With very little Cyrillic context, the language of the entire sentence can be decisive.
  if (foreignPhrases.every(looksLikeName)) return false;
  const [best, ...alternatives] = detectAll(words.join(' '));
  const onlyNames = cyrillicWords.every(word => titleWord.test(word));
  return best?.lang === 'en' || ((cyrillicWords.length === 1 || onlyNames)
    && alternatives.some(result => result.lang === 'en' && result.accuracy >= best.accuracy * 0.85));
}

export function isRussianText(text: string): boolean {
  // ICU does not split a period followed by a lowercase word. Also check Latin text in that position.
  const parts = prose(text).split(/[\r\n]+|(?<=[.!?…])\s+(?=\p{Script=Latin})/u);
  const whole: string[] = [];
  for (const part of parts) {
    for (const { segment } of sentences.segment(part)) {
      const tokens = segment.match(wordPattern) ?? [];
      if (!tokens.some(token => token === quotedName || !phraseBoundary.test(token))) continue;
      const cyrillicWords = tokens.filter(word => cyrillic.test(word));
      if (!isRussianCyrillic(cyrillicWords) || hasForeignProse(tokens, cyrillicWords)) return false;
      whole.push(...cyrillicWords);
    }
  }
  return isRussianCyrillic(whole);
}

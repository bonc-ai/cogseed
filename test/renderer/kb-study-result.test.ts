import { describe, it, expect } from 'vitest';
import { parseStudy, studyPrompt, studyTaskForPrompt } from '../../src/renderer-next/src/components/studyResult';

describe('Bot study replies', () => {
  const q = { question: 'Which?', options: ['A', 'B'], correct: 0, explain: 'First' };
  const quiz = { kind: 'study-quiz', questions: [q] };
  const map = { kind: 'study-map', title: 'T', branches: [{ label: 'Topic', points: ['A', 'B'] }] };
  it('accepts a fenced map and a bare quiz', () => {
    expect(parseStudy('```json\n' + JSON.stringify(map) + '\n```')).toEqual(map);
    expect(parseStudy(JSON.stringify(quiz))).toEqual(quiz);
  });
  it('keeps ambiguous, invalid or oversized content as ordinary replies', () => {
    for (const bad of [
      { ...q, correct: 2 },
      { ...q, correct: -1 },
      { ...q, options: ['A', 'A'] },
      { ...q, explain: '' },
    ]) {
      expect(parseStudy(JSON.stringify({ ...quiz, questions: [bad] }))).toBeNull();
    }
    for (const body of [
      'Example: ' + JSON.stringify(map),
      JSON.stringify({ ...map, branches: [] }),
      JSON.stringify({ ...quiz, questions: Array(21).fill(q) }),
      '{"kind":"study-map"',
    ])
      expect(parseStudy(body)).toBeNull();
  });
});

it('accepts grounded short answers and rejects mixed or missing answer types', () => {
  const short = {type:'short', question:'Why?', answer:'Reason', explain:'Evidence', hint:'Clue', excerpt:'Quote'};
  const parse = (q: unknown) => parseStudy(JSON.stringify({kind:'study-quiz',questions:[q]}));
  expect(parse(short)).toMatchObject({questions:[short]});
  expect(parse({...short,answer:' '})).toBeNull();
  expect(parse({...short,options:['A','B'],correct:1})).toBeNull();
  expect(parse({...short,type:'essay'})).toBeNull();
});

it('previews valid fourth-level detail beyond the archive limit without relaxing shape or size checks', () => {
  const branch = {label:'Group',points:[{label:'Topic',points:Array(8).fill('Fact')}]};
  const body = JSON.stringify({kind:'study-map',title:'Root',branches:Array(12).fill(branch)});
  expect(parseStudy(body)).toEqual(JSON.parse(body));
  expect(parseStudy(body.padEnd(50001))).toBeNull();
  expect(parseStudy(body.replace('"Fact"', '"Fact","extra"'))).toBeNull();
  expect(parseStudy(body.replace('"Fact"', '{"label":"extra","points":["leaf"]}'))).toBeNull();
});

it('requests archivable maps and recognizes both versions of the attachment prompt', () => {
  const t = (key: string, _fallback?: string, vars?: Record<string, unknown>) =>
    key === 'libraryBot.mapLimits' ? 'limit=' + vars?.limit : key;
  const prompt = studyPrompt('map', t);
  expect(prompt).toContain('limit=120');
  expect(studyTaskForPrompt(prompt, t)).toBe('map');
  expect(studyTaskForPrompt(prompt.replace('limit=120 ', ''), t)).toBe('map');
  expect(studyTaskForPrompt('Example: ' + prompt, t)).toBeUndefined();
  expect(studyPrompt('quiz', t)).not.toContain('limit=');
});

import { expect, it } from 'vitest';
import { assistantProse } from '../../src/renderer-next/src/components/assistantProse';
it('keeps factual punctuation and code untouched while presenting a plain reply', () => {
  const code = '```py\n# comment\nx = 2 ** 3\n```';
  const literal = '温度 -3°C，减少 2.5%，C#，a*b，`**literal**` https://example.org/#tag [[ontology:md:doc]]';
  expect(assistantProse('## **结论**\n- 核对完成。\n'+literal+'\n'+code)).toEqual('结论\n核对完成。\n'+literal+'\n'+code);
  expect(assistantProse('- 12.5\n**未完成\n```\n# text')).toEqual('- 12.5\n**未完成\n```\n# text');
});

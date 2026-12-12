import assert from 'node:assert/strict';

export const member = (source, signature) => {
  const at = source.indexOf(signature);
  assert.ok(at >= 0, signature);
  const start = source.lastIndexOf('\n', at) + 1;
  const end = source.indexOf('\n    }\n', start);
  return source.slice(start, end + '\n    }\n'.length);
};

export const line = (source, text) => {
  const at = source.indexOf(text);
  assert.ok(at >= 0, text);
  return source.slice(source.lastIndexOf('\n', at) + 1, source.indexOf(';\n', at) + 2);
};

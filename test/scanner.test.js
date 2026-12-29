'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'media', 'scanner.js'), 'utf8');
const part = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const layout = Function(`${part('const FULL', '\n')}\n${part('function layout(', 'function setColumns(')}\nreturn layout;`)();

test('the dots of the scanner keep a whole size, and a narrow panel shows fewer of them', () => {
  // The card of a 200 to 800 px panel, on an ordinary, a scaled and a Retina screen.
  for (const density of [1, 1.25, 1.5, 2]) for (let page = 140; page <= 740; page++) {
    const width = Math.round(page * density), { cell, columns, left } = layout(width, density);
    assert.ok(Number.isInteger(cell) && Number.isInteger(left), 'on whole screen pixels');
    assert.ok(cell / density >= 2.3, `the eye does not shrink: ${cell / density} px at ${page} px`);
    assert.equal(columns % 2, 0, 'the eye is in the middle');
    assert.ok(left <= 0 && left > -cell && columns * cell + left >= width, 'filled from edge to edge');
    assert.ok(columns <= 220, 'no wider than the files that are drawn');
  }
  assert.deepEqual([layout(564, 2).cell, layout(564, 2).columns], [5, 114], 'a usual panel: 3.6 screen pixels before');
});

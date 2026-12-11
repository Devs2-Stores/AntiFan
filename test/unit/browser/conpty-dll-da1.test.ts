import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { createConptyDllDa1Filter } from '../../../src/main/browser/conpty-dll-da1';

function harness() {
  const replies: string[] = [];
  const filter = createConptyDllDa1Filter((reply) => replies.push(reply));
  return { replies, filter };
}

describe('createConptyDllDa1Filter', () => {
  it('answers the boot query once and strips it from the output', () => {
    const { replies, filter } = harness();
    assert.equal(filter('\x1b[?9001h\x1b[cPS C:\\> '), '\x1b[?9001hPS C:\\> ');
    assert.equal(filter('\x1b[c'), '\x1b[c');
    assert.deepEqual(replies, ['\x1b[?1;2c']);
  });

  it('recognises a query split across reads without leaking its prefix', () => {
    const { replies, filter } = harness();
    assert.equal(filter('boot\x1b'), 'boot');
    assert.equal(filter('['), '');
    assert.equal(filter('cprompt'), 'prompt');
    assert.deepEqual(replies, ['\x1b[?1;2c']);
  });

  it('releases a held escape that turns out to be another sequence', () => {
    const { replies, filter } = harness();
    assert.equal(filter('x\x1b['), 'x');
    assert.equal(filter('31mred'), '\x1b[31mred');
    assert.deepEqual(replies, []);
  });

  it('stops scanning after the boot window', () => {
    const { replies, filter } = harness();
    filter('a'.repeat(256));
    assert.equal(filter('\x1b[c'), '\x1b[c');
    assert.deepEqual(replies, []);
  });
});

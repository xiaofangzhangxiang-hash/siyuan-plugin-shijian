import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import type { ConnectionProfile } from '../src/types.ts';

test('settings connection selection edits a draft without switching receivers or borrowing current rules', () => {
  // Exercise the actual component functions with the installed compiler, without
  // a browser session, kernel access, or a second component-testing framework.
  const source = readFileSync(new URL('../src/Settings.svelte', import.meta.url), 'utf8');
  const createStart = source.indexOf('  function newDraft(');
  const createEnd = source.indexOf('  let initial', createStart);
  const selectStart = source.indexOf('  function selectProfile(');
  const selectEnd = source.indexOf('  let claim', selectStart);
  assert(
    createStart >= 0 && createEnd > createStart && selectStart >= 0 && selectEnd > selectStart,
  );
  const code = ts.transpile(
    source.slice(createStart, createEnd) + source.slice(selectStart, selectEnd),
    {
      target: ts.ScriptTarget.ES2022,
    },
  );
  const profiles: ConnectionProfile[] = [
    {
      id: 'docker',
      name: '隔离自建',
      mode: 'docker',
      url: 'https://synthetic.example',
      token: 'synthetic-only',
      rules: [{ sourceId: 'same-source', automatic: false }],
      interval: 120,
    },
  ];
  const before = structuredClone(profiles);
  const draftView = new Function(
    'profiles',
    `
    let selectedProfileId = 'cloud', draft, url = '', token = '', claim = true, error = 'old', notice = 'old';
    ${code}
    return { selectProfile, state: () => ({ selectedProfileId, draft, url, token, claim, error, notice }) };
  `,
  )(profiles);
  draftView.selectProfile('docker');
  let state = draftView.state();
  assert.equal(state.selectedProfileId, 'docker');
  assert.deepEqual(state.draft, profiles[0]);
  assert.equal(state.claim, false);
  assert.equal(state.error, '');
  state.draft.rules[0].automatic = true;
  assert.deepEqual(profiles, before);
  draftView.selectProfile('');
  state = draftView.state();
  assert.equal(state.draft.mode, 'legacy', 'new connections require an explicit backend choice');
  assert.deepEqual(state.draft.rules, [], 'never copy current automatic rules to a new receiver');
  assert.equal(state.url, '');
  assert.equal(state.token, '');
  assert.equal(state.draft.interval, 60);
});

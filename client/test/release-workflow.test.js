'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/build.yml'), 'utf8').replace(/\r\n/g, '\n');

test('tag release is published by one job after all build artifacts are checked', () => {
  assert.equal((workflow.match(/uses: softprops\/action-gh-release@v2/g) || []).length, 1);
  const publish = workflow.slice(workflow.indexOf('\n  publish:\n'));
  assert.match(publish, /needs: \[build, build-server\]/);
  assert.match(publish, /startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.match(publish, /group: release-\$\{\{ github\.ref \}\}/);
  for (const name of ['installers-windows-latest', 'installers-ubuntu-latest', 'server-installers-linux']) {
    assert.ok(publish.includes(`name: ${name}`));
  }
  for (const file of ['.exe.blockmap', 'latest.yml', '.AppImage', 'latest-linux.yml', '-linux-x64.tar.gz', '-npm-sbom.cdx.json']) {
    assert.ok(publish.includes(file));
  }
  assert.match(publish, /fail_on_unmatched_files: true/);
  assert.ok(publish.indexOf('Проверка комплекта релиза') < publish.indexOf('softprops/action-gh-release'));
});


test('full builds run once for main PRs, version tags and manual dispatch', () => {
  const triggers = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\npermissions:'));
  assert.match(triggers, /\n  push:\n    tags:\n      - 'v\*'\n/);
  const push = triggers.slice(triggers.indexOf('  push:'), triggers.indexOf('  pull_request:'));
  assert.doesNotMatch(push, /\n    branches(?:-ignore)?:/);
  assert.match(triggers, /\n  pull_request:\n    branches: \[main\]\n/);
  assert.match(triggers, /\n  workflow_dispatch:/);
  assert.match(triggers, /group: build-\$\{\{ github\.event_name == 'pull_request' && format\('pr-\{0\}', github\.event\.pull_request\.number\) \|\| github\.run_id \}\}/);
  assert.match(triggers, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  const ci = fs.readFileSync(path.join(__dirname, '../../.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(ci, /\non:\n  push:\n  pull_request:\n/);
});

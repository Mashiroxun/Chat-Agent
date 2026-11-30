// 2026-11-23 回归：全量更新不能把用户安装的第三方插件/技能一起删掉。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { applyFullFromStaging } = await import('../electron/self-update-apply.js');

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

test('全量更新：第三方插件/技能保留，内置模块用新版，同名新目录不被旧版覆盖', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-update-modules-'));
  const rootDir = tmp;
  const staging = path.join(tmp, '.update-staging');
  const backup = path.join(tmp, '.update-old');

  // 旧安装：一个第三方插件、一个被改过的内置插件、一个第三方技能，
  // 以及一个与新包同名的旧用户目录（名字冲突时以新包为准）。
  write(path.join(rootDir, 'QQ Agent.exe'), 'old exe');
  write(path.join(rootDir, 'resources', 'app', 'plugins', 'thirdparty', 'index.js'), 'user plugin');
  write(path.join(rootDir, 'resources', 'app', 'plugins', 'builtin-plugin', 'index.js'), 'old builtin');
  write(path.join(rootDir, 'resources', 'app', 'plugins', 'removed-builtin', 'index.js'), 'removed builtin');
  write(path.join(rootDir, 'resources', 'app', 'skills', 'thirdparty-skill', 'index.js'), 'user skill');
  write(path.join(rootDir, 'resources', 'app', 'plugins', 'same-name', 'index.js'), 'old same-name');
  write(path.join(rootDir, 'resources', 'app', 'builtin-modules.json'), JSON.stringify({
    version: 2,
    modules: [
      { id: 'builtin-plugin', dir: 'builtin-plugin', kind: 'plugin' },
      { id: 'removed-builtin', dir: 'removed-builtin', kind: 'plugin' }
    ]
  }));

  // 新包：内置清单 + 内置模块新版 + 一个新出现的同名目录。
  write(path.join(staging, 'QQ Agent.exe'), 'new exe');
  write(path.join(staging, 'resources', 'app', 'electron', 'main.js'), '// new main');
  write(path.join(staging, 'resources', 'app', 'package.json'),
    JSON.stringify({ name: 'qq-agent', main: 'electron/main.js' }));
  write(path.join(staging, 'resources', 'app', 'builtin-modules.json'), JSON.stringify({
    version: 2,
    modules: [
      { id: 'builtin-plugin', dir: 'builtin-plugin', kind: 'plugin' }
    ]
  }));
  write(path.join(staging, 'resources', 'app', 'plugins', 'builtin-plugin', 'index.js'), 'new builtin');
  write(path.join(staging, 'resources', 'app', 'plugins', 'same-name', 'index.js'), 'new same-name');

  const summary = applyFullFromStaging({ staging, rootDir, backupDir: backup });

  assert.equal(fs.readFileSync(path.join(rootDir, 'resources', 'app', 'plugins', 'thirdparty', 'index.js'), 'utf8'),
    'user plugin', '第三方插件必须保留');
  assert.equal(fs.readFileSync(path.join(rootDir, 'resources', 'app', 'skills', 'thirdparty-skill', 'index.js'), 'utf8'),
    'user skill', '第三方技能必须保留');
  assert.equal(fs.readFileSync(path.join(rootDir, 'resources', 'app', 'plugins', 'builtin-plugin', 'index.js'), 'utf8'),
    'new builtin', '内置模块必须用新版');
  assert.equal(fs.readFileSync(path.join(rootDir, 'resources', 'app', 'plugins', 'same-name', 'index.js'), 'utf8'),
    'new same-name', '新包已有同名目录时不能拿旧用户目录覆盖');
  assert.equal(fs.existsSync(path.join(rootDir, 'resources', 'app', 'plugins', 'removed-builtin')), false,
    '新版已删除的内置模块不能被当成第三方扩展复活');
  assert.deepEqual(summary.preservedModules.sort(), ['plugins/thirdparty', 'skills/thirdparty-skill']);

  fs.rmSync(tmp, { recursive: true, force: true });
});

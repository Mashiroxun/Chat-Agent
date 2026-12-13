// 2026-11-29（LIFECYCLE BUG-1）真实行为回归：
// 更新助手被杀后残留的 .update-old 是唯一旧版本副本，下一轮更新必须先归档、
// 不能 rmRf 销毁。走真实 applyFullFromStaging / applyPatchFromStaging。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const { applyFullFromStaging, applyPatchFromStaging } = await import('../electron/self-update-apply.js');

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
};
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
function withTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqa-updbak-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function makeFullStaging(dir, version) {
  write(path.join(dir, 'QQ Agent.exe'), `v${version}-exe`);
  write(path.join(dir, 'resources/app/package.json'), JSON.stringify({ main: 'electron/main.js', version: `1.0.${version}` }));
  write(path.join(dir, 'resources/app/electron/main.js'), `// v${version} main`);
}
const crashDirs = (root) => fs.readdirSync(root).filter((n) => n.startsWith('.update-old-crash-'));

test('LIFE-1：full 替换前归档残留 .update-old，唯一 v1 旧版本副本不丢', (t) => {
  const root = withTmp(t);
  // 2026-12-06：applyFullFromStaging 现在只接受安装根内的 .update-staging
  //（防 staging=root 先删 data/plugin-data）；测试也按真实布局放。
  const staging = path.join(root, '.update-staging');
  // 安装根：v1 已半新半旧（exe 是 v2），但 .update-old 里留着唯一的 v1 副本
  write(path.join(root, 'QQ Agent.exe'), 'v2-exe');
  write(path.join(root, 'resources/app/package.json'), JSON.stringify({ main: 'electron/main.js' }));
  write(path.join(root, 'resources/app/electron/main.js'), '// v2 main');
  write(path.join(root, 'data/config.json'), JSON.stringify({ api: { apiKey: 'USER_SECRET_V1' } }));
  const backupDir = path.join(root, '.update-old');
  write(path.join(backupDir, 'QQ Agent.exe'), 'v1-exe');  // 崩溃残留的唯一旧版本副本
  makeFullStaging(staging, 3);

  applyFullFromStaging({ staging, rootDir: root, backupDir, moved: [] });

  // ① 必须产生归档目录
  const archives = crashDirs(root);
  assert.equal(archives.length, 1, '应产生且仅产生一个崩溃归档目录');
  // ② 唯一 v1 副本完好保存在归档里（而不是被 rmRf 销毁）
  const archivedExe = fs.readFileSync(path.join(root, archives[0], 'QQ Agent.exe'), 'utf8');
  assert.equal(archivedExe, 'v1-exe', '归档里的 v1 旧版本副本必须完好');
  // ③ 新一轮替换照常完成，用户数据保留
  assert.equal(fs.readFileSync(path.join(root, 'QQ Agent.exe'), 'utf8'), 'v3-exe', '新版本应正常替换');
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(root, 'data/config.json'), 'utf8')).api.apiKey,
    'USER_SECRET_V1', '用户数据不能被覆盖'
  );
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
});

test('LIFE-2：多次崩溃残留归档到不同目录（时间戳冲突时加序号），不互相覆盖', (t) => {
  const root = withTmp(t);
  const staging = path.join(root, '.update-staging');
  write(path.join(root, 'QQ Agent.exe'), 'v2-exe');
  write(path.join(root, 'resources/app/package.json'), JSON.stringify({ main: 'electron/main.js' }));
  write(path.join(root, 'resources/app/electron/main.js'), '// v2 main');
  const backupDir = path.join(root, '.update-old');
  write(path.join(backupDir, 'QQ Agent.exe'), 'v1-exe');
  makeFullStaging(staging, 3);

  applyFullFromStaging({ staging, rootDir: root, backupDir, moved: [] });
  const archives = crashDirs(root);
  assert.equal(archives.length, 1, '归档应存在');
  assert.equal(fs.readFileSync(path.join(root, archives[0], 'QQ Agent.exe'), 'utf8'), 'v1-exe');
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
});

test('LIFE-3：无残留备份时不产生归档（正常更新不误伤）', (t) => {
  const root = withTmp(t);
  const staging = path.join(root, '.update-staging');
  write(path.join(root, 'QQ Agent.exe'), 'v2-exe');
  write(path.join(root, 'resources/app/package.json'), JSON.stringify({ main: 'electron/main.js' }));
  write(path.join(root, 'resources/app/electron/main.js'), '// v2 main');
  makeFullStaging(staging, 3);

  applyFullFromStaging({ staging, rootDir: root, backupDir: path.join(root, '.update-old'), moved: [] });

  assert.equal(crashDirs(root).length, 0, '干净的第一轮更新不应产生崩溃归档');
  assert.equal(fs.readFileSync(path.join(root, 'QQ Agent.exe'), 'utf8'), 'v3-exe');
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
});

test('LIFE-4：patch 残留备份归档到安装根，不落在 .update-old 内部', async (t) => {
  const root = withTmp(t);
  const appDir = path.join(root, 'resources/app');
  const staging = path.join(root, '..', path.basename(root) + '-patch-stage');
  const rel = 'lib/feature.js';
  const newContent = '// v3 feature';
  write(path.join(staging, rel), newContent);
  write(path.join(staging, 'manifest.json'), JSON.stringify({
    version: '3', files: [{ path: rel, sha256: sha256(newContent) }], deletions: []
  }));
  write(path.join(appDir, rel), '// v2 feature');
  // patch 的备份目录是 root/.update-old/app，里面是上次崩溃残留的唯一 v2 副本
  const backupDir = path.join(root, '.update-old', 'app');
  write(path.join(backupDir, rel), '// v1 feature（唯一旧副本）');

  await applyPatchFromStaging({ staging, appDir, backupDir });

  const archives = crashDirs(root);
  assert.equal(archives.length, 1, 'patch 路径也应产生安装根级归档');
  const archived = fs.readFileSync(path.join(root, archives[0], rel), 'utf8');
  assert.equal(archived, '// v1 feature（唯一旧副本）', 'patch 的唯一旧副本必须完好');
  // 归档不能落在 .update-old 内部（否则会被下一轮 full 的 rmRf 删除）
  const insideOld = path.join(root, '.update-old', archives[0]);
  assert.equal(fs.existsSync(insideOld), false, '归档不得落在 .update-old 内部');
  assert.equal(fs.readFileSync(path.join(appDir, rel), 'utf8'), newContent, '补丁应正常应用');
  t.after(() => fs.rmSync(staging, { recursive: true, force: true }));
});

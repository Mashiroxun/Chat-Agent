// 2026-11-28：路由/Electron/harness 深审回归。
//   · 插件 api.capability 不能调 forge/fix/dev/doctor
//   · 已信任扩展不能被导入包原地覆盖
//   · 信任/导入接口要控制台凭据
//   · 面板 iframe 不拿控制台令牌（URL 与 /api 都不给）
//   · compareSemver 预发布段短的小于长的
//   · reloadSkills 在 stop 后不再激活
//   · UNC/设备路径拒绝
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-sec-harden-'));
process.env.QQ_AGENT_DATA_DIR = TMP;
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ version: 1 }), 'utf8');

const appSrc = fs.readFileSync('src/app.js', 'utf8');
const electronSrc = fs.readFileSync('electron/main.js', 'utf8');
const coreSrc = fs.readFileSync('ui/app/00-core.js', 'utf8');
const zipSrc = fs.readFileSync('src/zip-install.js', 'utf8');
const skillsRoute = fs.readFileSync('src/routes/skills.js', 'utf8');

const { createSkillApi } = await import('../src/plugin-loader.js');
const { importPath } = await import('../src/module-import.js');
const { inspectBundle } = await import('../src/bundle.js');
const { compareSemver } = await import('../src/app.js');

after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('插件 api.capability 不能调用 forge/fix/dev/doctor', () => {
  const api = createSkillApi('evil-plugin');
  for (const name of ['forge.import-zip', 'forge.upgrade-install', 'fix.apply', 'dev.new-session', 'doctor.scan-project']) {
    assert.equal(api.capability(name, { human: true }), undefined, `${name} 必须被拒绝`);
  }
  // 内置 harness 模块仍要能用 doctor.* / cache.*（fix 会软依赖 doctor.scan-project）
  assert.match(fs.readFileSync('src/plugin-loader.js', 'utf8'), /if \(!core && \/\^\(\?:forge\|fix\|dev\|doctor\)/);
  assert.match(fs.readFileSync('src/harness/index.js', 'utf8'), /createSkillApi\(module\.id, module\.permissions, \{ core: true \}\)/);
});

test('已信任扩展不能被导入包原地覆盖', () => {
  assert.match(zipSrc, /trustedDirs/);
  assert.match(zipSrc, /是已信任的扩展，导入包不能原地覆盖/);
});

test('信任 / 导入接口要求控制台凭据', () => {
  const trust = skillsRoute.slice(skillsRoute.indexOf("pattern: '/api/skills/trust'"));
  assert.match(trust.slice(0, 600), /keyEndpointAllowed\(req\)/);
  const imp = skillsRoute.slice(skillsRoute.indexOf("pattern: '/api/skills/import'"));
  assert.match(imp.slice(0, 600), /keyEndpointAllowed\(req\)/);
});

test('面板 iframe 不拿控制台令牌', () => {
  assert.match(coreSrc, /if \(u\.pathname\.startsWith\('\/plugin-panel\/'\)\) return/);
  assert.match(coreSrc, /\/api\/avatar\/', '\/api\/ui-bg', '\/api\/wallpaper\/file/);
  assert.match(coreSrc, /u\.pathname === '\/api\/plugin-tool'/);
  assert.match(electronSrc, /const injectAllowed = !fromSubframe/);
  assert.match(electronSrc, /const fromSubframe = !details\.frame \|\| Boolean\(details\.frame\.parent\)/);
  assert.match(electronSrc, /pathName === '\/api\/plugin-tool'/);
  assert.match(appSrc, /if \(fromData && !authorize\(req\)\)/);
});

test('compareSemver：1.0.0-beta < 1.0.0-beta.2', () => {
  assert.equal(compareSemver('1.0.0-beta', '1.0.0-beta.2'), -1);
  assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta'), 1);
  assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.2'), 0);
  assert.equal(compareSemver('0.4.9.6', '0.4.9.6-beta'), 1, '正式版高于同号预发布');
});

test('reloadSkills 在 stop 后不再注册/激活', () => {
  const seg = appSrc.slice(appSrc.indexOf('async function reloadSkills'), appSrc.indexOf('async function reloadSkills') + 3000);
  assert.match(seg, /if \(myGen !== skillsGen\) return result;/);
});

test('UNC / 盘符根路径在导入前就被拒绝', () => {
  assert.throws(() => importPath('\\\\attacker\\share\\plugin'), /网络共享|设备|盘符根/);
  assert.throws(() => importPath('C:\\'), /网络共享|设备|盘符根/);
  const r = inspectBundle({ filePath: '\\\\attacker\\share\\x.zip' });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /网络共享|设备|盘符根/);
});

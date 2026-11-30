import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, ROOT, getConfig } from '../../src/config.js';
import { currentProviders } from '../../src/providers.js';
import { chatCompletion, estimateCost } from '../../src/llm.js';
import { modelImageVerdict } from '../../src/vision-scan.js';
// The loader refreshes this entry only; version the helper URL to bypass its
// previous ESM cache when installing this update into a running desktop app.
// 2026-11-28 修（审查 P3）：硬编码 ?v=1.3.8 是运维陷阱 —— 每次改 lib/service.js
// 都必须记得手工 bump，漏了就命中旧模块缓存、改动**静默不生效**且无任何提示。
// 改用 lib/service.js 的 mtime 做版本（文件一变自动失效缓存）；静态 import
// 不能拼动态版本号，改走顶层 await 的动态 import。
const __serviceFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lib', 'service.js');
const { createDesktopPetService } = await import(`./lib/service.js?v=${fs.statSync(__serviceFile).mtimeMs.toString(36)}`);

let service;
let warn = () => {};
export function setup(api) {
  warn = api.warn;
  service = createDesktopPetService({ dataDir: DATA_DIR, getConfig, getProviders: currentProviders, chatCompletion, estimateCost, modelImageVerdict });
  api.log('桌面伙伴已加载；在「桌宠」页导入角色，自动屏幕观察默认关闭');
}
export function available() { return true; }
export function activate() {
  service?.start();
  // 首次启动（模型列表为空）时补种随包的默认角色。
  // 2026-10-24：默认皮从 Hiyori 换成 DS鼠控版 —— 用户明确要求「这个设为默认」，
  // 模型随包放在 assets/desktop-pet/DS鼠控版/（含 8 个动作组 / 44 个表情）。
  // 注意：只补种到 data 目录，不覆盖已有角色；列表非空时完全不动。
  const entry = path.join(ROOT, 'assets', 'desktop-pet', 'DS鼠控版', 'c_0120.model3.json');
  if (service && service.getState().models.length === 0 && fs.existsSync(entry)) {
    try { service.importModel(entry, { name: 'DS鼠控版' }); }
    catch (error) { warn(`默认角色导入失败：${error.message}`); service.onModelLoaded({ error: `默认角色导入失败：${error.message}` }); }
  }
}
export function deactivate() { service?.shutdown(); }
export function dispose() { service?.shutdown(); }
export const providers = { 'desktop.pet.service': () => service };

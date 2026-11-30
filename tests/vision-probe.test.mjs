// 视觉能力探测（2026-11-19）：接多种 API 时，探测结果必须反映"这个端点到底
// 能不能收图片"，不能把鉴权/限流/尺寸/审核问题误判成 no-vision。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyVisionProbe,
  visionScanTasks,
  detectModelVision,
  effectiveVisionEnabled,
  VISION_PROBE_PNG
} from '../src/vision-scan.js';

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });

const mockFetch = (status, body) => {
  let sent = null;
  globalThis.fetch = async (url, init) => {
    sent = { url: String(url), body: JSON.parse(String(init?.body ?? '{}')) };
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return () => sent;
};

test('探测图：64×64 的合法 PNG（不是 1×1，避免尺寸误判）', () => {
  const buf = Buffer.from(VISION_PROBE_PNG, 'base64');
  assert.equal(buf.slice(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(buf.readUInt32BE(16), 64);
  assert.equal(buf.readUInt32BE(20), 64);
});

test('分类：明确 text-only / 图片格式拒绝 → no-vision', () => {
  assert.equal(classifyVisionProbe(400, 'model only supports text input; image is not supported').verdict, 'no-vision');
  assert.equal(classifyVisionProbe(400, '该模型不支持图片输入').verdict, 'no-vision');
  assert.equal(classifyVisionProbe(415, 'invalid image_url').verdict, 'no-vision');
  assert.equal(classifyVisionProbe(422, 'unsupported image format').verdict, 'no-vision');
});

test('分类：401/403/404/429/5xx 一律 unknown', () => {
  for (const code of [401, 403, 404, 429, 500, 502]) {
    assert.equal(classifyVisionProbe(code, 'image input is not supported').verdict, 'unknown', `HTTP ${code}`);
  }
});

test('分类：模型名带 vision 的 not found 不能判 no-vision', () => {
  assert.equal(classifyVisionProbe(400, 'model "gpt-4-vision" not found').verdict, 'unknown');
  assert.equal(classifyVisionProbe(404, 'model gpt-4-vision does not exist').verdict, 'unknown');
});

test('分类：内容审核 → unknown，不能据此关掉看图', () => {
  for (const s of ['Inappropriate input/output rejected for security reasons', 'safety check failed', '内容审核未通过']) {
    assert.equal(classifyVisionProbe(400, s).verdict, 'unknown', s);
  }
});

test('分类：识别到图片但嫌尺寸 → vision', () => {
  assert.equal(classifyVisionProbe(400, 'image too small; minimum dimension is 28px').verdict, 'vision');
  assert.equal(classifyVisionProbe(400, '图片尺寸太小').verdict, 'vision');
});

test('分类：400 但没有图片/鉴权语义 → unknown（不武断判死）', () => {
  assert.equal(classifyVisionProbe(400, 'invalid request: temperature out of range').verdict, 'unknown');
  assert.equal(classifyVisionProbe(400, '').verdict, 'unknown');
});

test('扫描任务：本地端点没有 API Key 也要探测', () => {
  const tasks = visionScanTasks([
    { id: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', models: ['llava'], apiProtocol: 'openai' },
    { id: 'no-endpoint', models: ['x'] },
    { id: 'other', baseURL: 'https://x', apiKey: 'k', models: ['m'] }
  ]);
  assert.equal(tasks.length, 2);
  assert.deepEqual(tasks.map((t) => t.providerId), ['ollama', 'other']);
  assert.equal(tasks[0].apiKey, '');
});

test('detectModelVision：HTTP 200 + choices → vision', async () => {
  mockFetch(200, { choices: [{ message: { content: '棋盘格' } }] });
  const r = await detectModelVision({ baseUrl: 'https://api.example/v1', model: 'm', apiKey: 'k' });
  assert.equal(r.verdict, 'vision');
  assert.match(r.note, /棋盘格/);
});

test('detectModelVision：HTTP 200 但返回 error 体 → unknown', async () => {
  mockFetch(200, { error: { message: 'gateway failed' } });
  const r = await detectModelVision({ baseUrl: 'https://api.example/v1', model: 'm' });
  assert.equal(r.verdict, 'unknown');
});

test('detectModelVision：400 text-only → no-vision；400 尺寸/审核 → 不误判', async () => {
  mockFetch(400, { error: { message: 'model only supports text input' } });
  assert.equal((await detectModelVision({ baseUrl: 'https://api.example/v1', model: 'm' })).verdict, 'no-vision');

  mockFetch(400, { error: 'model only supports text input' });
  assert.equal((await detectModelVision({ baseUrl: 'https://api.example/v1', model: 'm' })).verdict, 'no-vision');

  mockFetch(400, { error: { message: 'image too small' } });
  assert.equal((await detectModelVision({ baseUrl: 'https://api.example/v1', model: 'm' })).verdict, 'vision');

  mockFetch(400, { error: { message: 'Inappropriate input/output rejected for security reasons' } });
  assert.equal((await detectModelVision({ baseUrl: 'https://api.example/v1', model: 'm' })).verdict, 'unknown');
});

test('effectiveVisionEnabled：识图模型在别的 provider 下时按那个 provider 判定', () => {
  const cfg = {
    api: { provider: 'opencode-go', model: 'deepseek-v4-flash', visionModel: 'deepseek-v4-pro' },
    providers: [{ id: 'other', models: ['deepseek-v4-pro'] }]
  };
  // 老实现只看主 provider（opencode-go）→ 会把 pro 的 no-vision 套到 other 上；
  // 新实现按 other|||deepseek-v4-pro 查，未知不阻断。
  assert.equal(effectiveVisionEnabled(cfg), true);
});

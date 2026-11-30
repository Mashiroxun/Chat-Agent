// 2026-11-27：B站下载管道的纯函数离线测试。
//
// 选流/解析/去重/错误脱敏这些逻辑一旦漂移，表现是“视频下不了/发错/把节点
// IP 发进群”，但都不需要联网就能锁住。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  stripHtml, parseDuration, extractBvid, signWbi, rankCandidates,
  fmtDuration, pickVideoStream, pickAudioStream,
  hostAllowedForCookie, videoMagicType, fileMagicType, briefFailure
} from '../plugins/media-download/bili.js';

test('stripHtml / parseDuration / extractBvid', () => {
  assert.equal(stripHtml('<span class="keyword">晴天</span> &amp; 周杰伦'), '晴天 & 周杰伦');
  assert.equal(parseDuration('4:29'), 269);
  assert.equal(parseDuration('1:02:03'), 3723);
  assert.equal(parseDuration('222:28'), 13348);
  assert.equal(parseDuration('N/A'), 0);
  assert.equal(extractBvid('看 https://b23.tv/BV1xx411c7mD 这个'), 'BV1xx411c7mD');
  assert.equal(extractBvid('没有 BV 号'), null);
});

test('signWbi：wts 计入签名、key 排序、w_rid 32 位 hex', () => {
  const out = signWbi({ b: 'x y', a: 1, w_rid: 'old', wts: 1 }, 'mixin');
  assert.equal(typeof out.wts, 'number');
  assert.match(out.w_rid, /^[0-9a-f]{32}$/);
  assert.equal(out.a, 1);
  assert.equal(out.b, 'x y');
});

test('rankCandidates：时长门槛 + 标题命中 + 热度排序', () => {
  const results = [
    { bvid: 'BV1', title: '周杰伦 晴天', duration: '4:29', play: 1_000_000 },
    { bvid: 'BV2', title: '晴天 (Live)', duration: '3:30', play: 2_000_000 },
    { bvid: 'BV3', title: '完全无关的视频', duration: '4:00', play: 9_999_999 },
    { bvid: 'BV4', title: '晴天 十小时合集', duration: '30:00', play: 100 }
  ];
  const ranked = rankCandidates(results, '晴天', { minDurationSec: 60, maxDurationMin: 6 });
  assert.deepEqual(ranked.map((r) => r.item.bvid), ['BV2', 'BV1'], '无关/超长被过滤，热度高的在前');
});

test('pickVideoStream / pickAudioStream：优先 H.264，按码率选', () => {
  const streams = [
    { codecid: 12, bandwidth: 100 },
    { codecid: 7, bandwidth: 200 },
    { codecid: 7, bandwidth: 800 }
  ];
  assert.equal(pickVideoStream(streams, false).bandwidth, 200, '低码率 H.264');
  assert.equal(pickVideoStream(streams, true).bandwidth, 800, '高码率 H.264');
  assert.equal(pickVideoStream([{ codecid: 12, bandwidth: 300 }], false).codecid, 12, '没有 H.264 时退回任意流');
  assert.equal(pickAudioStream([{ bandwidth: 300 }, { bandwidth: 100 }]).bandwidth, 100);
  assert.equal(pickVideoStream([]), null);
  assert.equal(fmtDuration(59), '59秒');
  assert.equal(fmtDuration(125), '2分5秒');
});

test('hostAllowedForCookie：只放 B站自家域', () => {
  for (const u of [
    'https://api.bilibili.com/x', 'https://www.bilibili.com/video',
    'https://upos-sz-mirror.bilivideo.com/a', 'https://i0.hdslb.com/a.jpg'
  ]) assert.equal(hostAllowedForCookie(u), true, u);
  for (const u of [
    'https://evilbilibili.com/a', 'https://bilibili.com.evil.com/a',
    'https://b23.tv/a', 'not a url'
  ]) assert.equal(hostAllowedForCookie(u), false, u);
});

test('videoMagicType / fileMagicType：只认 mp4/flv/webm 头', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-bili-magic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mk = (name, bytes) => { const p = path.join(dir, name); fs.writeFileSync(p, Buffer.from(bytes)); return p; };
  const mp4 = mk('a.bin', [0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0, 0, 0, 0, 0, 0, 0, 0]);
  const flv = mk('b.bin', [0x46, 0x4c, 0x56, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const webm = mk('c.bin', [0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const html = mk('d.bin', Buffer.from('<html>blocked</html>'));
  assert.equal(fileMagicType(mp4), 'mp4');
  assert.equal(fileMagicType(flv), 'flv');
  assert.equal(fileMagicType(webm), 'webm');
  assert.equal(fileMagicType(html), null);
  assert.equal(videoMagicType(fs.readFileSync(mp4)), 'mp4');
  assert.equal(videoMagicType(fs.readFileSync(html)), null);
});

test('briefFailure：网络错误映射为统一文案，兜底不泄露 host:port', () => {
  assert.match(briefFailure(new Error('connect ETIMEDOUT 115.56.95.6:8082')), /连不上/);
  assert.match(briefFailure(new Error('SESSDATA 失效')), /SESSDATA/);
  const unknown = briefFailure(new Error('神秘错误 1.2.3.4:8080'));
  assert.equal(unknown.includes('1.2.3.4'), false, '不能把节点 IP 发进群');
  assert.match(unknown, /B站节点|下载失败/);
});

// 测试入口的数据目录隔离（2026-12-05）。
//
// 背景：src/config.js 在模块求值的瞬间把 DATA_DIR 固化为
// `process.env.QQ_AGENT_DATA_DIR || <源码根>/data`。测试文件只要在进程内 import 了业务
// 模块（logger / plugin-loader / prompt / llm…）而没有先设这个变量，夹具日志就会写进
// 源码树默认的 data/logs/ —— 开发模式下那正是真实日志：每次 `npm test` 往当天的日志
// 里追加一批「模型 API HTTP 401」「提示词超预算」之类的假告警。
//
// 做法：package.json 的 check 脚本用 `--import` 预加载本文件，在**任何**业务模块被求值
// 之前把未设置的 QQ_AGENT_DATA_DIR 指到系统临时目录。
//   · 测试文件自己设了临时目录的（绝大多数）不受影响 —— 它们是在这之后才赋值，以它们为准；
//   · 整轮测试共用一个临时目录（与原先"共用源码树 data/"的并发面相同，只是换了位置），
//     由测试运行器的主进程在退出时清理；
//   · 单独跑一个文件：`node --import ./tests/_setup.mjs --test tests/xxx.test.mjs`。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.QQ_AGENT_DATA_DIR) {
  // QQ_AGENT_TEST_DATA_DIR 由主进程（测试运行器）创建并经环境变量传给各测试子进程
  const isRunner = !process.env.QQ_AGENT_TEST_DATA_DIR;
  const dir = isRunner
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'qqagent-test-data-'))
    : process.env.QQ_AGENT_TEST_DATA_DIR;
  process.env.QQ_AGENT_TEST_DATA_DIR = dir;
  process.env.QQ_AGENT_DATA_DIR = dir;
  if (isRunner) {
    process.on('exit', () => {
      try {
        // Windows 上子进程刚退出时文件句柄可能还没放开，带重试
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      } catch {
        // 清不掉就留在系统临时目录里，无害
      }
    });
  }
}

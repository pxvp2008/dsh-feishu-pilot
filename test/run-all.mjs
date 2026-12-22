// 顺序加载所有 *.test.mjs（node:test 在导入时注册用例）。
// 这个入口避免测试进程再 spawn 子进程，在受限终端/沙箱里也能跑完整套件。
import { readdir } from 'node:fs/promises';

const here = new URL('./', import.meta.url);
const files = (await readdir(here))
  .filter((name) => name.endsWith('.test.mjs'))
  .sort();

for (const file of files) await import(new URL(file, here));

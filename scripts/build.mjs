/**
 * 构建：Vite 打包前端 → tsc 编译服务端 → 追加运行时资源
 *
 * 依然是「本地构建、只把 dist 传到服务器」：
 * 线上那台机器只有 1.6G 内存，跑 bundler 容易 OOM，
 * 部署时也不该把构建链和 devDependencies 带上去。
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');
const PUBLIC = join(DIST, 'public');

const log = (msg) => console.log(`\x1b[36m▸ ${msg}\x1b[0m`);
const ok = (msg) => console.log(`\x1b[32m✓ ${msg}\x1b[0m`);

log('清理 dist');
await rm(DIST, { recursive: true, force: true });

log('打包前端（Vite + React）');
execFileSync('npx', ['vite', 'build'], { cwd: ROOT, stdio: 'inherit' });

log('编译服务端');
execFileSync('npx', ['tsc', '-p', 'tsconfig.server.json'], { cwd: ROOT, stdio: 'inherit' });

// 纯逻辑模块（rtc / 清晰度 / 输入层定位）单独编译一份，给 node --test 直接 import
log('编译可单测的纯逻辑模块');
execFileSync('npx', ['tsc', '-p', 'tsconfig.lib.json'], { cwd: ROOT, stdio: 'inherit' });

log('打包源视频控制扩展');
await mkdir(join(PUBLIC, 'downloads'), { recursive: true });
execFileSync('zip', ['-q', '-r', join(PUBLIC, 'downloads/source-control.zip'), 'source-control'], {
  cwd: join(ROOT, 'extensions'),
});
await cp(
  join(ROOT, 'extensions/source-control/README.md'),
  join(PUBLIC, 'downloads/source-control-README.txt'),
);

const walk = async (dir) => {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (entry.name.endsWith('.js')) out.push(full.slice(DIST.length + 1));
  }
  return out;
};

const jsFiles = await walk(DIST);
ok(`构建完成，产出 ${jsFiles.length} 个 JS 文件`);
for (const file of jsFiles.sort()) console.log(`    dist/${file}`);
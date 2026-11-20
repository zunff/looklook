/**
 * 构建：tsc 编译服务端和前端 → 拷贝静态资源到 dist/public
 *
 * 刻意做成「本地构建、只把 dist 传到服务器」：
 * 线上那台机器只有 1.6G 内存，跑 tsc 容易 OOM，
 * 而且部署时不该把 devDependencies 和构建链带上去。
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');

const log = (msg) => console.log(`\x1b[36m▸ ${msg}\x1b[0m`);
const ok = (msg) => console.log(`\x1b[32m✓ ${msg}\x1b[0m`);

log('清理 dist');
await rm(DIST, { recursive: true, force: true });

log('编译服务端');
execFileSync('npx', ['tsc', '-p', 'tsconfig.server.json'], { cwd: ROOT, stdio: 'inherit' });

log('编译前端');
execFileSync('npx', ['tsc', '-p', 'tsconfig.client.json'], { cwd: ROOT, stdio: 'inherit' });

log('拷贝静态资源');
const publicSrc = join(ROOT, 'public');
const publicDst = join(DIST, 'public');
await mkdir(publicDst, { recursive: true });

const entries = await readdir(publicSrc, { withFileTypes: true });
for (const entry of entries) {
  const from = join(publicSrc, entry.name);
  const to = join(publicDst, entry.name);
  if (entry.isDirectory()) {
    await cp(from, to, { recursive: true });
  } else {
    const info = await stat(from);
    if (info.isFile()) await cp(from, to);
  }
}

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
for (const f of jsFiles.sort()) console.log(`    dist/${f}`);

#!/usr/bin/env bash
#
# looklook 部署脚本
#
# 用法：
#   DEPLOY_HOST=root@1.2.3.4 ./deploy/deploy.sh                # 日常部署
#   DEPLOY_HOST=root@1.2.3.4 ./deploy/deploy.sh --bootstrap    # 首次（装 node、pnpm、systemd、nginx）
#   ./deploy/deploy.sh --dry-run                               # 只看会同步什么
#   ./deploy/deploy.sh --skip-build                            # 复用现有 dist
#
# 设计取舍：**在本地构建，只把 dist 传上去**。
# 线上那台机器只有 1.6G 内存，跑 tsc 容易 OOM；而且线上不需要
# TypeScript、不需要 devDependencies、不需要源码。
#
# 前置：
#   - 已配置 SSH 免密登录：ssh-copy-id $DEPLOY_HOST
#   - 本地有 pnpm
#   - 把 ICE_SERVERS 写进服务器上的 /opt/looklook/.env 以启用 TURN

set -euo pipefail

REMOTE="${DEPLOY_HOST:-root@47.120.45.202}"
REMOTE_DIR="${REMOTE_DIR:-/opt/looklook}"
SERVICE="looklook"
DOMAIN="${DOMAIN:-look.xishangqianxi.xyz}"
# 换域名之后根域名留一条 301 跳转（旧链接还能用）；不想保留就设 ROOT_DOMAIN=
ROOT_DOMAIN="${ROOT_DOMAIN-look-root-disabled}"
NODE_MAJOR="${NODE_MAJOR:-22}"
PNPM_VERSION="${PNPM_VERSION:-9.15.4}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"

BOOTSTRAP=0
DRY_RUN=0
SKIP_BUILD=0
for arg in "$@"; do
  case "$arg" in
    --bootstrap)  BOOTSTRAP=1 ;;
    --dry-run)    DRY_RUN=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    -h|--help)    sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() { printf '\033[36m▸ %s\033[0m\n' "$*"; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

SSH_OPTS=(-o ConnectTimeout=15 -o ServerAliveInterval=15)
rsh() { ssh "${SSH_OPTS[@]}" "$REMOTE" "$@"; }

# ---------------------------------------------------------------- 本地构建

if [ "$SKIP_BUILD" = 0 ]; then
  log "本地构建"
  ( cd "$HERE" && pnpm build ) || die "构建失败"
  ok "构建完成"
fi

[ -f "$HERE/dist/server/index.js" ] || die "dist/server/index.js 不存在，先跑一次 pnpm build"
[ -f "$HERE/dist/public/index.html" ] || die "dist/public/index.html 不存在，前端没构建出来"
[ -d "$HERE/dist/public/assets" ] || die "dist/public/assets 不存在，确认 vite build 是否成功"

# ---------------------------------------------------------------- 检查

log "检查 SSH 连通性：${REMOTE}"
rsh true || die "无法连接 ${REMOTE}。先跑：ssh-copy-id ${REMOTE}"
ok "SSH 正常"

if [ "$BOOTSTRAP" = 1 ]; then
  log "首次部署：准备工作"

  if ! rsh "command -v node >/dev/null 2>&1"; then
    log "安装 Node ${NODE_MAJOR}（NodeSource）"
    rsh "bash -c '
      set -e
      curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR}.x -o /tmp/ns.sh
      bash /tmp/ns.sh >/tmp/ns.log 2>&1
      apt-get install -y nodejs >/tmp/ns-install.log 2>&1
      node -v
    '" || die "Node 安装失败，看服务器上的 /tmp/ns-install.log"
  fi

  if ! rsh "command -v pnpm >/dev/null 2>&1"; then
    log "安装 pnpm ${PNPM_VERSION}"
    rsh "npm install -g pnpm@${PNPM_VERSION} --registry=${NPM_REGISTRY} >/tmp/pnpm-install.log 2>&1 && pnpm -v" \
      || die "pnpm 安装失败，看 /tmp/pnpm-install.log"
  fi

  rsh "command -v nginx >/dev/null 2>&1" || die "服务器上没有 nginx，请先安装"
  rsh "mkdir -p ${REMOTE_DIR} /var/www/certbot"

  log "配置 nginx（根域名 ${DOMAIN} 反代到 127.0.0.1:8080）"
  rsh "bash -s" <<REMOTE_NGINX
set -e
CONF=/etc/nginx/conf.d/looklook.conf
LEGACY=/etc/nginx/conf.d/xishangqianxi-https.conf
STAMP=\$(date +%Y%m%d%H%M%S)

if [ -f "\$CONF" ]; then
  echo "looklook.conf 已存在，跳过写入（想强制覆盖请先手动删除）"
else
  # 从 xishangqianxi-https.conf 里摘掉根域名的 server 块，避免 server_name 冲突
  if [ -f "\$LEGACY" ] && grep -q "server_name ${DOMAIN};" "\$LEGACY"; then
    cp "\$LEGACY" "\${LEGACY}.bak.\${STAMP}"
    python3 - "\$LEGACY" "${DOMAIN}" <<'PY'
import re, sys
path, domain = sys.argv[1], sys.argv[2]
src = open(path, encoding='utf-8').read()
out, i = [], 0
while True:
    m = re.search(r'^[ \t]*server[ \t]*\{', src[i:], re.M)
    if not m:
        out.append(src[i:]); break
    start = i + m.start()
    out.append(src[i:start])
    depth, j = 0, i + m.end() - 1
    while j < len(src):
        if src[j] == '{': depth += 1
        elif src[j] == '}':
            depth -= 1
            if depth == 0: break
        j += 1
    block = src[start:j+1]
    if re.search(r'server_name\s+' + re.escape(domain) + r'\s*;', block):
        print(f'[nginx] 移除根域名 server 块（{j+1-start} 字节）')
    else:
        out.append(block)
    i = j + 1
open(path, 'w', encoding='utf-8').write(''.join(out))
PY
    echo "已备份到 \${LEGACY}.bak.\${STAMP}"
  fi
fi
REMOTE_NGINX
fi

# ---------------------------------------------------------------- 同步

if [ "$DRY_RUN" = 1 ]; then
  log "试运行：会同步到 ${REMOTE}:${REMOTE_DIR}"
  rsync -avn --delete --exclude node_modules --exclude=/lib/ "$HERE/dist/" "$REMOTE:${REMOTE_DIR}/dist/"
  rsync -avn "$HERE/package.json" "$HERE/pnpm-lock.yaml" "$REMOTE:${REMOTE_DIR}/"
  exit 0
fi

log "同步构建产物 → ${REMOTE}:${REMOTE_DIR}"
rsync -az --delete --exclude=/lib/ "$HERE/dist/" "$REMOTE:${REMOTE_DIR}/dist/"
rsync -az "$HERE/package.json" "$HERE/pnpm-lock.yaml" "$REMOTE:${REMOTE_DIR}/"
# systemd unit 和 nginx 配置顺手也保证是新的
rsync -az "$HERE/deploy/looklook.service" "$REMOTE:/etc/systemd/system/${SERVICE}.service"
ok "已同步"

# nginx 站点配置：按 $DOMAIN 渲染模板。证书还没签就先跳过（见 deploy/setup-domain.sh）
log "同步 nginx 配置（域名 ${DOMAIN}）"
NGINX_TMP="$(mktemp)"
sed "s|__DOMAIN__|${DOMAIN}|g" "$HERE/deploy/nginx-looklook.conf" > "$NGINX_TMP"
if rsh "test -f /etc/letsencrypt/live/${DOMAIN}/fullchain.pem"; then
  rsync -az "$NGINX_TMP" "$REMOTE:/etc/nginx/conf.d/looklook.conf"
  rsh "nginx -t && systemctl reload nginx" || die "nginx 配置有误，检查 /etc/nginx/conf.d/"
  ok "nginx 已重载"
else
  echo "  /etc/letsencrypt/live/${DOMAIN}/ 还没有证书，跳过 —— 先跑：DOMAIN=${DOMAIN} ./deploy/setup-domain.sh"
fi
rm -f "$NGINX_TMP"

# 根域名 → 子域名 301（根域名的证书还在时才有意义）
if [ "$ROOT_DOMAIN" = "look-root-disabled" ]; then
  ROOT_DOMAIN="xishangqianxi.xyz"
fi
if [ -n "$ROOT_DOMAIN" ] && [ "$ROOT_DOMAIN" != "$DOMAIN" ] \
   && rsh "test -f /etc/letsencrypt/live/${ROOT_DOMAIN}/fullchain.pem"; then
  log "同步根域名跳转（${ROOT_DOMAIN} → ${DOMAIN}）"
  REDIRECT_TMP="$(mktemp)"
  sed -e "s|__DOMAIN__|${DOMAIN}|g" -e "s|__ROOT_DOMAIN__|${ROOT_DOMAIN}|g" \
    "$HERE/deploy/nginx-root-redirect.conf" > "$REDIRECT_TMP"
  rsync -az "$REDIRECT_TMP" "$REMOTE:/etc/nginx/conf.d/looklook-root-redirect.conf"
  rsh "nginx -t && systemctl reload nginx" || die "根域名跳转配置有误"
  rm -f "$REDIRECT_TMP"
  ok "根域名会 301 到 ${DOMAIN}"
fi

# ---------------------------------------------------------------- 依赖

log "安装生产依赖（pnpm）"
# 远端也要 pipefail：否则 pnpm 失败会被 tail 吞掉，部署"看起来成功"但依赖没装上
rsh "cd ${REMOTE_DIR} && set -o pipefail && pnpm install --prod --frozen-lockfile --registry=${NPM_REGISTRY} 2>&1 | tail -5" \
  || die "依赖安装失败（lockfile 与 package.json 不一致？本地跑一次 pnpm install --lockfile-only 再部署）"
ok "依赖就绪"

# ---------------------------------------------------------------- 重启

log "重启服务"
rsh "systemctl daemon-reload && systemctl enable ${SERVICE} >/dev/null 2>&1 && systemctl restart ${SERVICE}"
ok "服务已重启"

# ---------------------------------------------------------------- 健康检查

log "健康检查"
for i in $(seq 1 20); do
  if rsh "curl -fsS --max-time 3 http://127.0.0.1:8080/api/health >/dev/null 2>&1"; then
    ok "本机 8080 响应正常"
    break
  fi
  [ "$i" = 20 ] && { rsh "journalctl -u ${SERVICE} -n 30 --no-pager" || true; die "服务没起来"; }
  sleep 1
done

if rsh "curl -fsS --max-time 8 https://${DOMAIN}/api/health >/dev/null 2>&1"; then
  ok "https://${DOMAIN} 外网可访问"
  echo
  echo "  房主端  https://${DOMAIN}/host"
  echo "  观众端  https://${DOMAIN}/w/<房间码>"
else
  echo "  本机正常但外网域名不通 —— 检查 nginx 配置和云厂商安全组是否放行 443"
fi

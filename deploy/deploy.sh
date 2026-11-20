#!/usr/bin/env bash
#
# looklook 部署脚本
#
# 用法：
#   DEPLOY_HOST=root@1.2.3.4 ./deploy/deploy.sh                # 日常部署（同步 + 重启）
#   DEPLOY_HOST=root@1.2.3.4 ./deploy/deploy.sh --bootstrap    # 首次部署（装 node、配 systemd、配 nginx）
#   ./deploy/deploy.sh --dry-run                               # 只看会同步什么，不动服务器
#
# 前置：
#   - 已配置 SSH 免密登录：ssh-copy-id $DEPLOY_HOST
#   - 服务器是 Ubuntu/Debian，root 权限
#   - （可选）把 ICE_SERVERS 写进服务器上的 /opt/looklook/.env 以启用 TURN
#
# 除了 --bootstrap 会装 Node，其他操作都是幂等的，可以反复跑。

set -euo pipefail

REMOTE="${DEPLOY_HOST:-root@47.120.45.202}"
REMOTE_DIR="${REMOTE_DIR:-/opt/looklook}"
SERVICE="looklook"
DOMAIN="${DOMAIN:-xishangqianxi.xyz}"
NODE_MAJOR="${NODE_MAJOR:-22}"
NPM_REGISTRY="${NPM_REGISTRY:-https://registry.npmmirror.com}"

BOOTSTRAP=0
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --bootstrap) BOOTSTRAP=1 ;;
    --dry-run)   DRY_RUN=1 ;;
    -h|--help)   sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() { printf '\033[36m▸ %s\033[0m\n' "$*"; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

SSH_OPTS=(-o ConnectTimeout=15 -o ServerAliveInterval=15)
rsh() { ssh "${SSH_OPTS[@]}" "$REMOTE" "$@"; }

# ---------------------------------------------------------------- 检查

log "检查 SSH 连通性：$REMOTE"
rsh true || die "无法连接 ${REMOTE}。先跑：ssh-copy-id ${REMOTE}"
ok "SSH 正常"

if [ "$BOOTSTRAP" = 1 ]; then
  log "首次部署：准备工作"

  rsh "command -v node >/dev/null 2>&1 && node -v" || {
    log "安装 Node ${NODE_MAJOR}（NodeSource）"
    rsh "bash -c '
      set -e
      curl -fsSL https://deb.nodesource.com/setup_${NODE_MAJOR}.x -o /tmp/ns.sh
      bash /tmp/ns.sh >/tmp/ns.log 2>&1
      apt-get install -y nodejs >/tmp/ns-install.log 2>&1
      node -v
    '" || die "Node 安装失败，看服务器上的 /tmp/ns-install.log；国内网络可能需要在 sources.list 里换源"
  }

  rsh "command -v nginx >/dev/null 2>&1" || die "服务器上没有 nginx，请先安装"
  rsh "mkdir -p $REMOTE_DIR /var/www/certbot"

  log "配置 nginx（根域名 $DOMAIN 反代到 127.0.0.1:8080）"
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
# 删掉 server_name 匹配目标域名的那个 server { ... } 块（含花括号配平）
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

  # 配置文件和 systemd unit 一起推上去，再启用
fi

# ---------------------------------------------------------------- 同步代码

EXCLUDES=(
  --exclude '.git'
  --exclude 'node_modules'
  --exclude '.env'
  --exclude '.DS_Store'
  --exclude '*.log'
)

if [ "$DRY_RUN" = 1 ]; then
  log "试运行：以下文件会被同步到 $REMOTE:$REMOTE_DIR"
  rsync -avn --delete "${EXCLUDES[@]}" "$HERE/" "$REMOTE:$REMOTE_DIR/"
  exit 0
fi

log "同步代码 → $REMOTE:$REMOTE_DIR"
rsync -az --delete "${EXCLUDES[@]}" "$HERE/" "$REMOTE:$REMOTE_DIR/"
ok "代码已同步"

# ---------------------------------------------------------------- nginx 配置

if [ "$BOOTSTRAP" = 1 ]; then
  log "写入 nginx 配置"
  rsync -az "$HERE/deploy/nginx-looklook.conf" "$REMOTE:/etc/nginx/conf.d/looklook.conf"
  rsh "nginx -t && systemctl reload nginx" || die "nginx 配置有误，已保留现场，检查 /etc/nginx/conf.d/"
  ok "nginx 已重载"
fi

# ---------------------------------------------------------------- 依赖

log "安装依赖（${NPM_REGISTRY}）"
rsh "cd $REMOTE_DIR && npm install --omit=dev --no-audit --no-fund --registry=$NPM_REGISTRY 2>&1 | tail -3"
ok "依赖就绪"

# ---------------------------------------------------------------- systemd

log "配置并重启服务"
rsync -az "$HERE/deploy/looklook.service" "$REMOTE:/etc/systemd/system/$SERVICE.service"
rsh "systemctl daemon-reload && systemctl enable $SERVICE >/dev/null 2>&1 && systemctl restart $SERVICE"
ok "服务已重启"

# ---------------------------------------------------------------- 健康检查

log "健康检查"
for i in $(seq 1 15); do
  if rsh "curl -fsS --max-time 3 http://127.0.0.1:8080/api/ice >/dev/null 2>&1"; then
    ok "本机 8080 响应正常"
    break
  fi
  [ "$i" = 15 ] && { rsh "journalctl -u $SERVICE -n 30 --no-pager" || true; die "服务没起来"; }
  sleep 1
done

if rsh "curl -fsS --max-time 8 https://$DOMAIN/api/ice >/dev/null 2>&1"; then
  ok "https://$DOMAIN 外网可访问"
  echo
  echo "  房主端  https://$DOMAIN/host"
  echo "  观众端  https://$DOMAIN/w/<房间码>"
else
  echo "  本机正常但外网域名不通 —— 检查 nginx 配置和云厂商安全组是否放行 443"
fi

#!/usr/bin/env bash
#
# 给 looklook 配一个独立子域名：签证书 + 装 nginx 站点配置。
#
# 用法：
#   DOMAIN=look.xishangqianxi.xyz ./deploy/setup-domain.sh
#   DOMAIN=look.xishangqianxi.xyz ./deploy/setup-domain.sh --dry-run
#
# 前置（这一步脚本替你做不了）：
#   1. DNS 加一条 A 记录：主机记录 = 子域名前缀，记录值 = 服务器公网 IP；
#   2. 云厂商安全组放行 TCP 80（Let's Encrypt 验证用）和 TCP 443。
#
# 做的事：
#   1. 确认域名已经解析到这台机器（没指过来就别往下走，免得签出一张废证书）；
#   2. 先写一个只监听 80 的临时 server 块，让 /.well-known/acme-challenge/ 能访问；
#   3. certbot webroot 签证书（复用服务器上已有的 certbot 账号，不交互）；
#   4. 渲染 deploy/nginx-looklook.conf（WebSocket 反代 + 80 跳 443）并 reload。
#
# 幂等：证书已存在时 --keep-until-expiring，重复跑不会重新签。

set -euo pipefail

DOMAIN="${DOMAIN:-look.xishangqianxi.xyz}"
REMOTE="${DEPLOY_HOST:-root@47.120.45.202}"
PUBLIC_IP="${PUBLIC_IP:-47.120.45.202}"
CERT_DIR="/etc/letsencrypt/live/${DOMAIN}"
WEBROOT="/var/www/certbot"
ACME_CONF="/etc/nginx/conf.d/looklook-acme.conf"
SITE_CONF="/etc/nginx/conf.d/looklook.conf"

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数: $arg" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() { printf '\033[36m▸ %s\033[0m\n' "$*"; }
ok()  { printf '\033[32m✓ %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

SSH_OPTS=(-o ConnectTimeout=15 -o ServerAliveInterval=15)
rsh() { ssh "${SSH_OPTS[@]}" "$REMOTE" "$@"; }

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

# ---------------------------------------------------------------- 1. DNS

log "检查 ${DOMAIN} 的解析"
RESOLVED="$(dig +short "$DOMAIN" A | tail -1 || true)"
if [ "$RESOLVED" != "$PUBLIC_IP" ]; then
  die "${DOMAIN} 现在解析到「${RESOLVED:-空}」，不是这台机器（${PUBLIC_IP}）。
  先去 DNS 里加一条 A 记录：主机记录 = ${DOMAIN%%.*}，记录值 = ${PUBLIC_IP}，TTL 600。
  生效后再跑这个脚本（dig +short ${DOMAIN} A 能返回 ${PUBLIC_IP} 就行）。"
fi
ok "解析正确：${DOMAIN} → ${RESOLVED}"

log "检查 SSH 连通性：${REMOTE}"
rsh true || die "连不上 ${REMOTE}"
ok "SSH 正常"

if [ "$DRY_RUN" = 1 ]; then
  log "试运行：只检查，不改服务器"
  exit 0
fi

# ---------------------------------------------------------------- 2. 临时 80 块

log "写临时 HTTP 配置（给 Let's Encrypt 验证用）"
cat > "$TMP_DIR/acme.conf" <<EOF
# 由 deploy/setup-domain.sh 生成，签完证书会删掉
server {
    listen 80;
    listen [::]:80;
    server_name ${DOMAIN};

    location ^~ /.well-known/acme-challenge/ {
        root ${WEBROOT};
    }
}
EOF
rsh "mkdir -p ${WEBROOT}"
scp -q "${SSH_OPTS[@]}" "$TMP_DIR/acme.conf" "$REMOTE:$ACME_CONF"
rsh "nginx -t && systemctl reload nginx" || die "nginx 配置有误，检查 $ACME_CONF"
ok "HTTP 验证入口就绪"

# ---------------------------------------------------------------- 3. 证书

log "签发证书：${DOMAIN}"
if rsh "test -f ${CERT_DIR}/fullchain.pem"; then
  rsh "certbot renew --cert-name ${DOMAIN} --quiet" || die "证书续期失败"
  ok "证书已存在，走续期"
else
  rsh "certbot certonly --webroot -w ${WEBROOT} -d ${DOMAIN} --non-interactive --agree-tos \
      --keep-until-expiring --deploy-hook 'systemctl reload nginx'" \
    || die "证书签发失败。常见原因：80 端口没放行、DNS 还没生效、或 80 上有别的站点抢了 server_name"
  ok "证书已签发"
fi

# ---------------------------------------------------------------- 4. 站点配置

log "安装 nginx 站点配置"
sed "s|__DOMAIN__|${DOMAIN}|g" "$HERE/deploy/nginx-looklook.conf" > "$TMP_DIR/looklook.conf"
scp -q "${SSH_OPTS[@]}" "$TMP_DIR/looklook.conf" "$REMOTE:$SITE_CONF"
rsh "rm -f ${ACME_CONF} && nginx -t && systemctl reload nginx" || die "nginx 配置有误，检查 ${SITE_CONF}"
ok "nginx 已重载"

# ---------------------------------------------------------------- 5. 自检

log "外网自检"
for i in $(seq 1 10); do
  if curl -fsS --max-time 6 "https://${DOMAIN}/api/health" >/dev/null 2>&1; then
    ok "https://${DOMAIN} 可以访问"
    echo
    echo "  房主端  https://${DOMAIN}/host"
    echo "  观众端  https://${DOMAIN}/w/<房间码>"
    echo
    echo "  之后部署记得带上域名：DOMAIN=${DOMAIN} ./deploy/deploy.sh"
    exit 0
  fi
  sleep 2
done
die "https://${DOMAIN}/api/health 不通 —— 检查安全组是否放行 443、以及 nginx 是否 reload 成功"

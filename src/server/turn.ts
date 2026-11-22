/**
 * ICE 服务器（STUN / TURN）列表。
 *
 * 为什么需要 TURN：跨省 / 跨运营商的对称 NAT 打洞基本打不通，只能靠中继。
 * 而中继要么自建 coturn（还得在云厂商控制台放行 3478 和 49160-49200），
 * 要么用托管服务 —— 这里支持后者：
 *
 *   CF_TURN_KEY_ID      Cloudflare Realtime 里的 TURN Key ID
 *   CF_TURN_API_TOKEN   对应的 API Token（只在服务器上，永远不下发到浏览器）
 *
 * 浏览器拿到的是**短期凭证**：服务器用长期 token 去换，换完缓存到快过期为止。
 * 好处是不用碰云主机的端口和安全组，Cloudflare 那边 3478 / 443 / 53 都是通的。
 *
 * 没配这两个变量时，行为跟以前完全一样：只用 ICE_SERVERS 里写死的那几条。
 */

import type { IceServerConfig } from '../shared/protocol.js';

/** 浏览器拿到的凭证有效期（秒）；Cloudflare 默认 86400，这里短一点更安全 */
const TTL_SECONDS = Math.max(600, Number(process.env.CF_TURN_TTL ?? 6 * 3600));
/** 提前这么久续期，别等最后一个请求刚好过期 */
const RENEW_MARGIN_MS = 5 * 60 * 1000;

interface CloudflareTurnResponse {
  iceServers?: {
    urls?: string | string[];
    username?: string;
    credential?: string;
  };
}

let cached: { servers: IceServerConfig[]; expiresAt: number } | null = null;
/** 同一时刻只发一次请求，多个页面同时刷新不要打爆 Cloudflare 的接口 */
let inflight: Promise<IceServerConfig[] | null> | null = null;

export function cloudflareTurnConfigured(): boolean {
  return !!process.env.CF_TURN_KEY_ID && !!process.env.CF_TURN_API_TOKEN;
}

/** 中继是从哪来的：托管（Cloudflare）/ 自己写死在 ICE_SERVERS 里 / 根本没有 */
export function turnMode(base: IceServerConfig[]): 'cloudflare' | 'static' | 'none' {
  if (cloudflareTurnConfigured()) return 'cloudflare';
  const hasTurn = base.some((server) => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some((url) => typeof url === 'string' && (url.startsWith('turn:') || url.startsWith('turns:')));
  });
  return hasTurn ? 'static' : 'none';
}

async function fetchCloudflareTurn(): Promise<IceServerConfig[] | null> {
  const keyId = process.env.CF_TURN_KEY_ID;
  const token = process.env.CF_TURN_API_TOKEN;
  if (!keyId || !token) return null;

  const url = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ ttl: TTL_SECONDS }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    throw new Error(`${response.status} ${(await response.text()).slice(0, 200)}`);
  }

  const data = (await response.json()) as CloudflareTurnResponse;
  const raw = data.iceServers?.urls;
  const urls = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  const { username, credential } = data.iceServers ?? {};
  if (urls.length === 0 || !username || !credential) {
    throw new Error('返回里没有可用的 iceServers');
  }
  return [{ urls, username, credential }];
}

/**
 * 给浏览器用的完整列表：静态 STUN + （如果配了）Cloudflare TURN。
 * 任何一步失败都退回静态列表 —— 没有中继顶多是打洞失败，不能连 STUN 都没有。
 */
export async function resolveIceServers(base: IceServerConfig[]): Promise<IceServerConfig[]> {
  if (!cloudflareTurnConfigured()) return base;

  const now = Date.now();
  if (cached && cached.expiresAt > now) return [...base, ...cached.servers];
  if (inflight) {
    const servers = await inflight;
    return servers ? [...base, ...servers] : base;
  }

  inflight = (async () => {
    try {
      const servers = await fetchCloudflareTurn();
      if (!servers) return null;
      cached = { servers, expiresAt: Date.now() + TTL_SECONDS * 1000 - RENEW_MARGIN_MS };
      return servers;
    } catch (err) {
      // 拿不到新凭证时，宁可继续用快过期的那份，也别把中继整个撤掉
      console.warn('[warn] Cloudflare TURN 凭证获取失败:', (err as Error).message);
      return cached?.servers ?? null;
    } finally {
      inflight = null;
    }
  })();

  const servers = await inflight;
  return servers ? [...base, ...servers] : base;
}

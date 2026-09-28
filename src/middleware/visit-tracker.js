import crypto from 'node:crypto';
import { addVisitorDwell, recordVisitEvent } from '../db.js';

const COOKIE = 'vid';
const COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
const VID_RE = /^[a-f0-9]{32}$/;

const CRAWLERS = [
  ['googlebot', /googlebot|adsbot-google|mediapartners-google|google-inspectiontool|storebot-google|googleother/i],
  ['bingbot', /bingbot|msnbot|adidxbot/i],
  ['yandex', /yandexbot|yandeximages|yandexmobilebot|yandexrenderresourcesbot|yandexaccessibilitybot|yandexmetrika|yandex\.com\/bots/i],
  ['baidu', /baiduspider/i],
  ['duckduck', /duckduckbot/i],
  ['applebot', /applebot/i],
  ['mailru', /mail\.ru_bot/i],
  ['sogou', /sogou/i],
  ['seznam', /seznambot/i],
  ['petal', /petalbot/i],
  ['bytespider', /bytespider/i],
  ['ahrefs', /ahrefsbot/i],
  ['semrush', /semrushbot/i],
  ['mj12', /mj12bot/i],
  ['dotbot', /dotbot/i],
  ['rogerbot', /rogerbot/i],
  ['screamingfrog', /screaming frog/i],
  ['archive', /archive\.org_bot|ia_archiver/i],
  ['ai-crawler', /gptbot|chatgpt-user|oai-searchbot|claudebot|anthropic-ai|amazonbot|ccbot|perplexitybot|google-extended/i],
  ['seo-crawler', /dataforseo|serpstatbot|megaindex/i],
  ['facebook', /facebookexternalhit|facebot/i],
  ['twitter', /twitterbot/i],
  ['telegram', /telegrambot/i],
  ['slack', /slackbot/i],
  ['discord', /discordbot/i],
  ['whatsapp', /whatsappbot/i],
  ['linkedin', /linkedinbot/i],
  ['pinterest', /pinterestbot/i],
  ['reddit', /redditbot/i],
  ['vk', /vkshare|vkbot/i],
  ['monitor', /uptimerobot|uptime-kuma|pingdom|statuscake|betteruptime|freshping|site24x7|hetrixtools|healthchecks\.io/i],
  ['http-client', /curl\/|wget\/|python-requests|python-urllib|go-http-client|java\/|okhttp|libwww-perl|scrapy|httpclient|axios\/|node-fetch|undici/i],
  ['generic-bot', /crawler|spider|\bbot\b/i],
];

const SKIP_EXT = /\.(css|js|mjs|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|mp3|mp4|zip|fb2|epub|mobi|azw3?|pdf)$/i;

function classifyCrawler(ua) {
  const value = String(ua || '');
  if (!value.trim()) return 'empty-ua';
  for (const [name, re] of CRAWLERS) {
    if (re.test(value)) return name;
  }
  return '';
}

function isPrivateIp(ip) {
  const value = String(ip || '').replace(/^::ffff:/, '').toLowerCase();
  if (!value || value === '::1' || value === '127.0.0.1') return true;
  if (value.startsWith('10.') || value.startsWith('192.168.') || value.startsWith('169.254.')) return true;
  if (value.startsWith('fe80:') || value.startsWith('fc') || value.startsWith('fd')) return true;
  const parts = value.split('.');
  if (parts.length === 4 && parts[0] === '172') {
    const second = Number(parts[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function forwardedClientIp(req) {
  const real = String(req.headers['x-real-ip'] || '').split(',')[0].trim().replace(/^::ffff:/, '');
  if (real && !isPrivateIp(real)) return real;
  const chain = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((part) => part.trim().replace(/^::ffff:/, ''))
    .filter(Boolean);
  for (const hop of chain) {
    if (!isPrivateIp(hop)) return hop;
  }
  return real || chain[0] || '';
}

function clientIp(req) {
  const socketIp = String(req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  const picked = socketIp && !isPrivateIp(socketIp) ? socketIp : (forwardedClientIp(req) || socketIp);
  return String(picked || '').slice(0, 64);
}

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return '';
      }
    }
  }
  return '';
}

function isCandidate(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = req.path || '/';
  if (path.startsWith('/api/')) return false;
  if (path.startsWith('/health')) return false;
  if (path.startsWith('/admin/live-logs')) return false;
  if (path.startsWith('/set-lang')) return false;
  if (path === '/favicon.ico' || path === '/logo.png') return false;
  if (SKIP_EXT.test(path)) return false;
  return true;
}

function responseTracked(res) {
  const status = res.statusCode || 0;
  if (status < 200 || status >= 300) return false;
  const type = String(res.getHeader('content-type') || '').toLowerCase();
  if (type.includes('text/html')) return true;
  if (type.includes('opds') || type.includes('atom+xml') || type.includes('application/xml') || type.includes('text/xml')) return true;
  return false;
}

function identify(req, res) {
  const ua = String(req.headers['user-agent'] || '').slice(0, 300);
  const ip = clientIp(req);
  const crawler = classifyCrawler(ua);
  const path = String(req.path || '/').slice(0, 256);
  const username = String(req.user?.username || '');
  if (crawler) {
    return {
      visitorKey: `bot:${crawler}`,
      kind: 'bot',
      crawler,
      ip,
      path,
      userAgent: ua,
      username: username.slice(0, 64),
    };
  }

  let vid = readCookie(req, COOKIE);
  if (!VID_RE.test(vid)) {
    vid = crypto.randomBytes(16).toString('hex');
    const secure = Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
    res.append('Set-Cookie', `${COOKIE}=${vid}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
  }
  return {
    visitorKey: `h:${vid}`,
    kind: 'human',
    crawler: '',
    ip,
    path,
    userAgent: ua,
    username: username.slice(0, 64),
  };
}

export function presenceHandler(req, res) {
  try {
    const ms = Math.floor(Number(req.body?.ms) || 0);
    if (ms >= 1000 && ms <= 120000 && !classifyCrawler(req.headers['user-agent'])) {
      const vid = readCookie(req, COOKIE);
      if (VID_RE.test(vid)) addVisitorDwell(`h:${vid}`, ms);
    }
  } catch (err) {
    console.warn('[visits] presence failed:', err.message);
  }
  res.json({ ok: true });
}

export function visitTracker(req, res, next) {
  let pending = null;
  try {
    if (isCandidate(req)) pending = identify(req, res);
  } catch (err) {
    console.warn('[visits] identify failed:', err.message);
  }
  if (pending) {
    res.on('finish', () => {
      try {
        if (!responseTracked(res)) return;
        const username = String(req.user?.username || pending.username || '').slice(0, 64);
        recordVisitEvent({ ...pending, username, path: String(req.path || pending.path || '/').slice(0, 256) });
      } catch (err) {
        console.warn('[visits] record failed:', err.message);
      }
    });
  }
  next();
}

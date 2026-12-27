import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const IDX = String(process.env.ACCOUNT || '1');
const BASE = (process.env.TARGET_URL || '').trim().replace(/\/+$/, '');
const TOKENS_URL = (process.env.TOKENS_URL || '').trim();
const FP_SEED = (process.env.APP_SEED || 'default-seed').trim();
const FORCE = String(process.env.FORCE || '').toLowerCase() === 'true';
const IS_MANUAL_CHECK = process.env.EVENT_NAME === 'workflow_dispatch' && !FORCE;
const RESULT_DIR = path.join(process.cwd(), 'results');
const RESULT_FILE = path.join(RESULT_DIR, `result-${IDX.padStart(3, '0')}.txt`);

const fp = crypto
  .createHash('sha256')
  .update(`${FP_SEED}:acc${IDX}`)
  .digest('hex')
  .slice(0, 32);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fmtHM(ms) {
  const totalMin = Math.max(0, Math.floor(ms / 60e3));
  const hrs = Math.floor(totalMin / 60);
  const mins = String(totalMin % 60).padStart(2, '0');
  return `${hrs}:${mins}`;
}

function saveResult(text) {
  fs.mkdirSync(RESULT_DIR, { recursive: true });
  fs.writeFileSync(RESULT_FILE, `${text}\n`, 'utf8');
}

function decodeJwt(token) {
  try {
    const part = String(token || '').split('.')[1];
    if (!part) return {};
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

function isTokenExpired(token) {
  if (!token) return true;
  const payload = decodeJwt(token);
  if (!payload?.exp) return false;
  return payload.exp * 1000 <= Date.now() + 60e3;
}

function pickBestToken(...list) {
  const valid = list.filter((t) => t && !isTokenExpired(t));
  if (!valid.length) return list.find(Boolean) || '';
  return valid.sort((a, b) => (decodeJwt(b)?.exp || 0) - (decodeJwt(a)?.exp || 0))[0];
}

function isAuthError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    err?.status === 401 ||
    msg.includes('يجب تسجيل الدخول') ||
    msg.includes('unauthorized') ||
    msg.includes('invalid token') ||
    msg.includes('jwt expired') ||
    msg.includes('token expired')
  );
}

function isSuspendedError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return (
    msg.includes('موقوف') ||
    msg.includes('توقيف') ||
    msg.includes('إيقاف') ||
    msg.includes('حظر') ||
    msg.includes('محظور') ||
    msg.includes('غير شرعية') ||
    msg.includes('suspended') ||
    msg.includes('banned')
  );
}

let accountLabel = `acc${IDX}`;

async function fetchRemoteToken() {
  if (!TOKENS_URL) return '';
  try {
    const sep = TOKENS_URL.includes('?') ? '&' : '?';
    const res = await fetch(`${TOKENS_URL}${sep}acc=${IDX}`, { redirect: 'follow' });
    const data = await res.json().catch(() => ({}));
    if (data?.ok && data?.token) return String(data.token).trim();
  } catch (e) {
    console.warn(`Remote fetch failed acc${IDX}:`, e.message);
  }
  return '';
}

async function deleteRemoteAccount(email) {
  if (!TOKENS_URL) return false;
  try {
    const res = await fetch(TOKENS_URL, {
      method: 'POST',
      redirect: 'follow',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'delete',
        acc: IDX,
        index: IDX,
        email,
      }),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok && data?.ok !== false;
  } catch (e) {
    console.warn(`Remote delete failed acc${IDX}:`, e.message);
    return false;
  }
}

async function handleSuspended(leftMs) {
  if (leftMs > 0) {
    saveResult(`⛔ ${accountLabel} ${fmtHM(leftMs)} (موقوف)`);
    console.log(`Suspended but active acc${IDX}: ${fmtHM(leftMs)} left`);
    return;
  }
  const deleted = await deleteRemoteAccount(accountLabel);
  if (deleted) {
    saveResult(`🗑️ تم اقفال الحساب ${accountLabel} من قبل ادارة ugeen.live وتم حدفه من قاعدة بيانات github`);
    console.log(`Deleted suspended expired acc${IDX}: ${accountLabel}`);
  } else {
    saveResult(`❌ ${accountLabel}: موقوف ومنتهي (فشل الحذف من القاعدة)`);
    console.warn(`Failed deleting acc${IDX}: ${accountLabel}`);
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

async function main() {
  if (!BASE) throw new Error('TARGET_URL غير موجود في Secrets');

  const remoteToken = await fetchRemoteToken();
  const userDataDir = path.join(os.homedir(), '.app-cache', `profile-acc${IDX}`);
  fs.mkdirSync(userDataDir, { recursive: true });

  const executablePath = findChrome();
  const browser = await puppeteer.launch({
    executablePath,
    headless: 'new',
    userDataDir,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  try {
    const page = await browser.newPage();
    const defaultUA = await browser.userAgent();
    const cleanUA = defaultUA.replace(/HeadlessChrome/g, 'Chrome');
    await page.setUserAgent(cleanUA);
    await page.setViewport({ width: 1280, height: 800 });

    const initialToken = !isTokenExpired(remoteToken) ? remoteToken : '';

    await page.evaluateOnNewDocument((t) => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      window.chrome = { runtime: {} };
      Object.defineProperty(navigator, 'languages', {
        get: () => ['ar-MA', 'ar', 'fr-FR', 'fr', 'en-US', 'en'],
      });
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
      if (t) localStorage.setItem('jsonwebToken', t);
    }, initialToken);

    await page.goto(`${BASE}/renew.html`, {
      waitUntil: 'networkidle2',
      timeout: 60000,
    });

    const cachedToken = await page.evaluate(() => localStorage.getItem('jsonwebToken') || '');
    const token = pickBestToken(remoteToken, cachedToken);
    if (token && token !== cachedToken) {
      await page.evaluate((t) => localStorage.setItem('jsonwebToken', t), token);
    }

    if (!token || isTokenExpired(token)) {
      const tokEmail = decodeJwt(token)?.email;
      if (tokEmail) accountLabel = tokEmail;
      throw new Error('التوكن منتهي الصلاحية');
    }

    const tokEmail = decodeJwt(token)?.email;
    if (tokEmail) accountLabel = tokEmail;

    const cookies = await page.cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

    async function api(endpoint, opts = {}) {
      const res = await fetch(`${BASE}${endpoint}`, {
        method: opts.method || 'GET',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          Cookie: cookieHeader,
          'User-Agent': cleanUA,
          Origin: BASE,
          Referer: `${BASE}/renew.html`,
          'x-fingerprint': fp,
          ...(opts.headers || {}),
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch {}
      if (res.status < 200 || res.status >= 300) {
        const err = new Error(json?.message || json?.error || `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return json;
    }

    let sub;
    try {
      sub = await api('/api/v1/subscriptions');
    } catch (err) {
      if (isSuspendedError(err)) {
        await handleSuspended(0);
        return;
      }
      if (isAuthError(err)) throw new Error('التوكن منتهي الصلاحية');
      throw err;
    }

    if (sub?.user?.email) accountLabel = sub.user.email;

    const expMs = sub?.active?.expired_at
      ? new Date(sub.active.expired_at).getTime()
      : 0;
    const leftMs = expMs - Date.now();

    if (IS_MANUAL_CHECK) {
      saveResult(
        leftMs > 0
          ? `✅ ${accountLabel} ${fmtHM(leftMs)}`
          : `❌ ${accountLabel}: منتهي`
      );
      console.log(`Check only acc${IDX}: ${fmtHM(leftMs)} left`);
      return;
    }

    if (!FORCE && leftMs > 6 * 3600e3) {
      console.log(`Skip acc${IDX}: ${fmtHM(leftMs)} left`);
      return;
    }

    let codeRes;
    try {
      codeRes = await api('/api/v1/codes');
    } catch (err) {
      if (isSuspendedError(err)) {
        await handleSuspended(leftMs);
        return;
      }
      throw err;
    }

    const codeToken = codeRes?.token;
    if (!codeToken) throw new Error('ما قدرناش نجيبو كود التفعيل');

    await fetch(
      `${BASE}/api/v1/codes/download?token=${encodeURIComponent(codeToken)}`,
      {
        method: 'GET',
        redirect: 'follow',
        headers: {
          Authorization: `Bearer ${token}`,
          Cookie: cookieHeader,
          'User-Agent': cleanUA,
          Origin: BASE,
          Referer: `${BASE}/renew.html`,
          'x-fingerprint': fp,
        },
      }
    ).catch(() => {});

    const payload = decodeJwt(codeToken);
    const code = payload?.code?.code;
    if (!code) throw new Error('فشل استخراج الكود من التوكن');

    let renewed = false;
    try {
      await page.reload({ waitUntil: 'networkidle2', timeout: 60000 });
      await page.evaluate((activationCode) => {
        const input =
          document.querySelector('input[name*="code" i]') ||
          document.querySelector('input[placeholder*="كود"]') ||
          document.querySelector('input[type="text"]') ||
          document.querySelector('input');
        if (input) {
          input.focus();
          input.value = activationCode;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const selects = Array.from(document.querySelectorAll('select'));
        for (const sel of selects) {
          const allOpt = Array.from(sel.options).find(
            (o) =>
              o.text.includes('جميع الباقات') ||
              o.text.toLowerCase().includes('all')
          );
          if (allOpt) {
            sel.value = allOpt.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        const btn = Array.from(document.querySelectorAll('button')).find((b) =>
          b.textContent.includes('تفعيل')
        );
        if (btn) btn.click();
      }, code);

      await sleep(5000);
      const afterSub = await api('/api/v1/subscriptions').catch(() => null);
      const afterExp = afterSub?.active?.expired_at
        ? new Date(afterSub.active.expired_at).getTime()
        : 0;
      if (afterExp > expMs) renewed = true;
    } catch (uiErr) {
      console.warn(`UI fallback acc${IDX}:`, uiErr.message);
    }

    if (!renewed) {
      const bouquets = await api('/api/v1/bouquets').catch(() => []);
      const list = Array.isArray(bouquets)
        ? bouquets
        : bouquets?.bouquets || bouquets?.data || [];
      const allBouquet =
        list.find((b) => String(b?.name || '').includes('جميع')) || list[0];
      const bouquetId = allBouquet?.id || 1;

      try {
        await api('/api/v1/subscriptions', {
          method: 'POST',
          body: { bouquetId, code, token: codeToken },
        });
      } catch (err) {
        if (isSuspendedError(err)) {
          await handleSuspended(leftMs);
          return;
        }
        throw err;
      }
    }

    const finalSub = await api('/api/v1/subscriptions').catch(() => null);
    const finalExp = finalSub?.active?.expired_at
      ? new Date(finalSub.active.expired_at).getTime()
      : 0;
    const finalTime = finalExp > Date.now() ? ` ${fmtHM(finalExp - Date.now())}` : '';
    saveResult(`🔃 ${accountLabel}${finalTime}`);
    console.log(`Done acc${IDX}`);
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`Error acc${IDX}:`, err.message);
  saveResult(`❌ ${accountLabel}: ${err.message}`);
  process.exit(1);
});

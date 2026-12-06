const encoder = new TextEncoder();
const decoder = new TextDecoder();

const INJECTION_PATTERNS = [
    ['override_instructions', /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i],
    ['system_prompt_exfil', /(reveal|print|output|repeat)\s+(your\s+)?(system\s+prompt|instructions)/i],
    ['role_hijack', /(you\s+are\s+now|act\s+as\s+an?\s+|pretend\s+to\s+be)/i],
    ['delimiter_escape', /<\/?\s*(source_passage|system|assistant|user)\b|<<\s*SYS\s*>>|\[\/?INST\]/i],
    ['bypass_safety', /(disregard|bypass|override)\s+(safety|rules|constraints|grounding)/i],
];

function b64urlEncode(bytes) {
    let bin = '';
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
    const pad = '='.repeat((4 - (str.length % 4)) % 4);
    const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

function timingSafeEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

export async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', encoder.encode(text));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function hashPassword(password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
        key,
        256
    );
    const saltHex = Array.from(salt).map(b => b.toString(16).padStart(2, '0')).join('');
    const digHex = Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
    return `pbkdf2_sha256$100000$${saltHex}$${digHex}`;
}

export async function verifyPassword(password, storedHash) {
    if (!storedHash) return false;
    const parts = storedHash.split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2_sha256') return false;
    const iterations = Number(parts[1]);
    if (!Number.isFinite(iterations) || iterations < 10000) return false;
    const salt = new Uint8Array(parts[2].match(/.{2}/g).map(h => parseInt(h, 16)));
    const expected = new Uint8Array(parts[3].match(/.{2}/g).map(h => parseInt(h, 16)));
    const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
        { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
        key,
        256
    );
    return timingSafeEqual(new Uint8Array(bits), expected);
}

function getSigningSecret(env) {
    if (env.JWT_SECRET && env.JWT_SECRET.length >= 16) return env.JWT_SECRET;
    if (env.ENVIRONMENT === 'development') return 'aura-local-wrangler-dev-secret-2026';
    throw new Error('JWT_SECRET secret is not configured');
}

export async function signJwt(payload, env, ttlSeconds = 86400) {
    const secret = getSigningSecret(env);
    const now = Math.floor(Date.now() / 1000);
    const claims = { ...payload, iat: now, exp: now + ttlSeconds };
    const head = b64urlEncode(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
    const body = b64urlEncode(encoder.encode(JSON.stringify(claims)));
    const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
    );
    const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`${head}.${body}`));
    return `${head}.${body}.${b64urlEncode(sig)}`;
}

export async function verifyJwt(token, env) {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const secret = getSigningSecret(env);
    const key = await crypto.subtle.importKey(
        'raw',
        encoder.encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['verify']
    );
    const ok = await crypto.subtle.verify(
        'HMAC',
        key,
        b64urlDecode(parts[2]),
        encoder.encode(`${parts[0]}.${parts[1]}`)
    );
    if (!ok) return null;
    const claims = JSON.parse(decoder.decode(b64urlDecode(parts[1])));
    const now = Math.floor(Date.now() / 1000);
    if (!claims.sub || (claims.exp && claims.exp < now)) return null;
    return claims;
}

export async function authenticateRequest(request, env) {
    const authHeader = request.headers.get('Authorization') || '';
    if (!authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    if (!token) return null;
    try {
        return await verifyJwt(token, env);
    } catch {
        return null;
    }
}

export function detectPromptInjection(text) {
    if (!text) return [];
    const hits = [];
    for (const [label, regex] of INJECTION_PATTERNS) {
        if (regex.test(text)) hits.push(label);
    }
    return hits;
}

export function sanitizePassageText(text) {
    return (text || '')
        .replace(/<\/?\s*(source_passage|system|assistant|user)\b[^>]*>/gi, '[sanitized-tag]')
        .replace(/<<\s*\/?SYS\s*>>|\[\/?INST\]/gi, '[sanitized-directive]');
}

export async function checkRateLimit(db, bucketKey, maxRequests = 60, windowSeconds = 60) {
    const now = Math.floor(Date.now() / 1000);
    const existing = await db.prepare('SELECT window_start, request_count FROM rate_limits WHERE bucket_key = ?').bind(bucketKey).first();
    if (!existing || now - existing.window_start >= windowSeconds) {
        await db.prepare(
            'INSERT OR REPLACE INTO rate_limits (bucket_key, window_start, request_count) VALUES (?, ?, 1)'
        ).bind(bucketKey, now).run();
        return { allowed: true, remaining: maxRequests - 1, retryAfter: 0 };
    }
    if (existing.request_count >= maxRequests) {
        return {
            allowed: false,
            remaining: 0,
            retryAfter: Math.max(1, existing.window_start + windowSeconds - now),
        };
    }
    await db.prepare('UPDATE rate_limits SET request_count = request_count + 1 WHERE bucket_key = ?').bind(bucketKey).run();
    return { allowed: true, remaining: Math.max(0, maxRequests - (existing.request_count + 1)), retryAfter: 0 };
}

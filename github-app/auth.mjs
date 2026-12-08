/**
 * Zero-dependency GitHub App cryptography & authentication helpers:
 * - Webhook HMAC-SHA256 verification (constant-time)
 * - GitHub App RS256 JWT minting
 * - Installation Access Token exchange with short-lived in-memory caching
 */
import crypto from 'node:crypto';

function base64UrlEncode(input) {
	const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
	return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

/**
 * Verifies GitHub's `X-Hub-Signature-256` header (`sha256=<64 hex chars>`).
 * Returns false on missing, malformed, or mismatched signatures.
 */
export function verifyWebhookSignature(rawBody, signatureHeader, secret) {
	if (typeof secret !== 'string' || secret.length === 0) return false;
	if (typeof signatureHeader !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(signatureHeader)) {
		return false;
	}
	const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
	const expectedHex = crypto.createHmac('sha256', secret).update(bodyBuf).digest('hex');
	const actualBuf = Buffer.from(signatureHeader.slice('sha256='.length).toLowerCase(), 'hex');
	const expectedBuf = Buffer.from(expectedHex, 'hex');
	if (actualBuf.length !== expectedBuf.length) return false;
	return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Mints a GitHub App JWT signed with RS256 (max 10 minutes per GitHub API rules).
 */
export function createAppJwt({ appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000) }) {
	if (!appId) throw new Error('GitHub App ID is required');
	if (!privateKeyPem) throw new Error('GitHub App private key PEM is required');

	const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
	const payload = base64UrlEncode(
		JSON.stringify({
			iat: nowSec - 60,
			exp: nowSec + 540,
			iss: String(appId)
		})
	);
	const signingInput = `${header}.${payload}`;
	const sig = crypto.sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKeyPem);
	return `${signingInput}.${base64UrlEncode(sig)}`;
}

/**
 * Creates a cached installation token provider for a GitHub App.
 */
export function createInstallationTokenProvider({
	appId,
	privateKeyPem,
	apiBaseUrl = 'https://api.github.com',
	fetchImpl = globalThis.fetch
}) {
	const cache = new Map();
	const cleanApiBase = String(apiBaseUrl).replace(/\/+$/, '');

	return async function getInstallationToken(installationId) {
		const key = String(installationId);
		const cached = cache.get(key);
		if (cached && cached.expiresAtMs - 120_000 > Date.now()) {
			return cached.token;
		}

		const jwt = createAppJwt({ appId, privateKeyPem });
		const res = await fetchImpl(`${cleanApiBase}/app/installations/${encodeURIComponent(key)}/access_tokens`, {
			method: 'POST',
			headers: {
				Accept: 'application/vnd.github+json',
				Authorization: `Bearer ${jwt}`,
				'User-Agent': 'OAKe-GitHub-App/0.1',
				'X-GitHub-Api-Version': '2022-11-28'
			}
		});
		if (!res.ok) {
			const text = await res.text().catch(() => '');
			throw new Error(`Failed to obtain installation token (${res.status}): ${text.slice(0, 200)}`);
		}
		const data = await res.json();
		const expiresAtMs = data.expires_at ? Date.parse(data.expires_at) : Date.now() + 50 * 60_000;
		cache.set(key, { token: data.token, expiresAtMs });
		return data.token;
	};
}

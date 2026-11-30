// A throwaway timestamp authority made with OpenSSL, for tests that need real tokens offline.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const utc = (date) => date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';

/** Creates a root and a timestamp certificate in `dir`. `lifetimeSeconds` sets when both expire. */
export function createTsa(dir, { lifetimeSeconds = 86400 } = {}) {
	fs.mkdirSync(dir, { recursive: true });
	const at = (name) => path.join(dir, name).replace(/\\/g, '/');
	const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
	fs.writeFileSync(
		at('openssl.cnf'),
		`[ca]
default_ca = test_ca
[test_ca]
database = ${at('index.txt')}
new_certs_dir = ${dir.replace(/\\/g, '/')}
serial = ${at('ca.serial')}
default_md = sha256
policy = any
unique_subject = no
[any]
commonName = supplied
[req]
distinguished_name = dn
[dn]
[ca_ext]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign
[tsa_ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,timeStamping
[tsa]
default_tsa = test_tsa
[test_tsa]
serial = ${at('tsa.serial')}
signer_cert = ${at('tsa.pem')}
signer_key = ${at('tsa.key')}
certs = ${at('tsa.pem')}
signer_digest = sha256
default_policy = 1.2.3.4.1
digests = sha256
ess_cert_id_alg = sha256
`
	);
	fs.writeFileSync(at('index.txt'), '');
	fs.writeFileSync(at('ca.serial'), '01\n');
	fs.writeFileSync(at('tsa.serial'), '01\n');
	const start = utc(new Date(Date.now() - 60_000));
	const end = utc(new Date(Date.now() + lifetimeSeconds * 1000));
	for (const name of ['root', 'tsa']) {
		run('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-config', at('openssl.cnf'), '-subj', `/CN=Test ${name}`, '-keyout', at(`${name}.key`), '-out', at(`${name}.csr`));
	}
	const sign = ['ca', '-batch', '-notext', '-config', at('openssl.cnf'), '-startdate', start, '-enddate', end];
	run(...sign, '-selfsign', '-keyfile', at('root.key'), '-extensions', 'ca_ext', '-in', at('root.csr'), '-out', at('root.pem'));
	run(...sign, '-cert', at('root.pem'), '-keyfile', at('root.key'), '-extensions', 'tsa_ext', '-in', at('tsa.csr'), '-out', at('tsa.pem'));
	return { dir, rootFile: at('root.pem') };
}

/** Answers a DER timestamp request. */
export function reply(tsaDir, request) {
	const at = (name) => path.join(tsaDir, name);
	fs.writeFileSync(at('request.tsq'), request);
	execFileSync('openssl', ['ts', '-reply', '-config', at('openssl.cnf'), '-queryfile', at('request.tsq'), '-out', at('reply.tsr')], { stdio: 'pipe' });
	return fs.readFileSync(at('reply.tsr'));
}

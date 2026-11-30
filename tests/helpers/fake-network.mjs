// Preloaded into the CLI with --import. Timestamp requests go to the local test authority;
// calendar requests get a pending receipt. Nothing leaves the computer.
import { reply } from './local-tsa.mjs';

const calendar = 'https://alice.btc.calendar.opentimestamps.org';

globalThis.fetch = async (url, init) => {
	const target = new URL(url);
	if (target.protocol === 'http:') return new Response(reply(process.env.TEST_TSA_DIR, Buffer.from(init.body)));
	if (target.pathname === '/digest') {
		const uri = Buffer.from(calendar);
		const payload = Buffer.concat([Buffer.from([uri.length]), uri]);
		// Attestation marker, "pending" tag, payload.
		return new Response(Buffer.concat([Buffer.from('0083dfe30d2ef90c8e', 'hex'), Buffer.from([payload.length]), payload]));
	}
	throw new Error(`unexpected request to ${url}`);
};

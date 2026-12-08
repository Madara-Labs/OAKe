import http from 'node:http';
import { reply } from './local-tsa.mjs';

const CALENDAR = 'https://alice.btc.calendar.opentimestamps.org';
const tsaDir = process.argv[2];

const server = http.createServer((req, res) => {
	const chunks = [];
	req.on('data', (c) => chunks.push(c));
	req.on('end', () => {
		const body = Buffer.concat(chunks);
		if (req.method === 'POST' && req.url === '/digest') {
			const uri = Buffer.from(CALENDAR, 'utf8');
			const payload = Buffer.concat([Buffer.from([uri.length]), uri]);
			const receipt = Buffer.concat([
				Buffer.from('0083dfe30d2ef90c8e', 'hex'),
				Buffer.from([payload.length]),
				payload
			]);
			res.writeHead(200, { 'Content-Type': 'application/vnd.opentimestamps.v1' });
			res.end(receipt);
			return;
		}
		if (req.method === 'POST') {
			try {
				const tsr = reply(tsaDir, body);
				res.writeHead(200, { 'Content-Type': 'application/timestamp-reply' });
				res.end(tsr);
			} catch (err) {
				res.writeHead(500);
				res.end(String(err));
			}
			return;
		}
		res.writeHead(404);
		res.end('not found');
	});
});

server.listen(0, '127.0.0.1', () => {
	const { port } = server.address();
	process.stdout.write(`${port}\n`);
});

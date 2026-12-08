// Spawns an ephemeral loopback HTTP child server so synchronous CLI invocations (`spawnSync`)
// never deadlock the test process's event loop. Nothing ever leaves 127.0.0.1.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'test-server-worker.mjs');

export async function startFakeNetwork(tsaDir) {
	const child = spawn(process.execPath, [WORKER, tsaDir], {
		stdio: ['ignore', 'pipe', 'inherit']
	});
	const port = await new Promise((resolve, reject) => {
		let buf = '';
		child.stdout.on('data', (chunk) => {
			buf += chunk.toString('utf8');
			const nl = buf.indexOf('\n');
			if (nl !== -1) {
				resolve(Number(buf.slice(0, nl).trim()));
			}
		});
		child.on('error', reject);
		child.on('exit', (code) => reject(new Error(`test server exited early (${code})`)));
	});

	const baseUrl = `http://127.0.0.1:${port}`;
	return {
		baseUrl,
		tsaUrl: `${baseUrl}/tsa`,
		otsUrl: baseUrl,
		close: async () => {
			child.kill();
		}
	};
}

/**
 * Terminal commands shown under "Check it yourself". Users paste these into a shell,
 * so paths are quoted and names from proof files must be plain identifiers.
 */
(() => {
	'use strict';

	const PLAIN = /^[A-Za-z0-9_-]+$/;
	const isWindows = (platform) => /^win/i.test(platform || '');

	/** Unpacks a proof into ~/oake-check/<id> and moves there; the other commands run from it. */
	function unzipCommand(bundlePath, entryId, platform) {
		if (!bundlePath || !PLAIN.test(entryId || '')) return null;
		const dir = `"$HOME/oake-check/${entryId}"`;
		if (isWindows(platform)) {
			const file = `'${bundlePath.replace(/['‘’‚‛]/g, '$&$&')}'`;
			return `Expand-Archive -Force -LiteralPath ${file} -DestinationPath ${dir}; cd ${dir}`;
		}
		const file = `'${bundlePath.replace(/'/g, `'\\''`)}'`;
		return `mkdir -p "$HOME/oake-check" && unzip -o ${file} -d ${dir} && cd ${dir}`;
	}

	/** One OpenSSL check per timestamp file in the proof. */
	function timestampCommands(digestHex, entryId, tsaIds, platform) {
		if (!/^[0-9a-fA-F]{64}$/.test(digestHex || '') || !PLAIN.test(entryId || '')) return [];
		// Windows has no certificate file of its own; Git for Windows ships one.
		let roots = /linux/i.test(platform || '') ? '/etc/ssl/certs/ca-certificates.crt' : '/etc/ssl/cert.pem';
		let setup = '';
		if (isWindows(platform)) {
			roots = '$ca';
			// Some OpenSSL installs point to a settings file that is missing. Git's folder layout varies by version.
			setup =
				"$env:OPENSSL_CONF='NUL'; " +
				'$ca = (Get-ChildItem "$env:ProgramFiles\\Git" -Recurse -Filter ca-bundle.crt | Select-Object -First 1).FullName; ';
		}
		return (tsaIds || [])
			.filter((id) => PLAIN.test(id))
			.map((id) => `${setup}openssl ts -verify -digest ${digestHex} -in rfc3161/${entryId}-${id}.tsr -CAfile ${roots}`);
	}

	/** The proof holds no copy of the original file, so the digest is given directly. */
	function otsCommand(digestHex) {
		return /^[0-9a-fA-F]{64}$/.test(digestHex || '') ? `ots verify -d ${digestHex} proof.ots` : null;
	}

	/** Which authorities the tokens in a verified proof came from, taken from their file names. */
	function tokenIds(tokens, entryId) {
		return (tokens || []).flatMap((t) => {
			const name = String(t.filename || t.token_ref || '').split('/').pop();
			return name.startsWith(`${entryId}-`) && name.endsWith('.tsr') ? [name.slice(entryId.length + 1, -4)] : [];
		});
	}

	function helpText(platform) {
		const windows = isWindows(platform);
		const shell = windows ? 'PowerShell (not Command Prompt)' : 'a terminal';
		const openssl = windows ? 'OpenSSL and Git for Windows' : 'OpenSSL';
		return `Optional. Run these in ${shell}, in order. The first unpacks the proof. The openssl checks need ${openssl}. The ots check needs the OpenTimestamps client and a local Bitcoin node.`;
	}

	globalThis.OakeCheckCommands = { unzipCommand, timestampCommands, otsCommand, tokenIds, helpText };
})();

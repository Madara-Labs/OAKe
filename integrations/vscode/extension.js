'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const vscode = require('vscode');

function getConfig() {
	const cfg = vscode.workspace.getConfiguration('oake');
	return {
		cliPath: cfg.get('cliPath', 'oake') || 'oake',
		offline: Boolean(cfg.get('offline', false))
	};
}

function getWorkspaceRoot(uri) {
	const folder = uri
		? vscode.workspace.getWorkspaceFolder(uri)
		: vscode.workspace.workspaceFolders?.[0];
	return folder ? folder.uri.fsPath : process.cwd();
}

function runOake(args, cwd) {
	const { cliPath } = getConfig();
	return new Promise((resolve) => {
		execFile(cliPath, args, { cwd, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
			resolve({
				code: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
				stdout: stdout || '',
				stderr: stderr || (err && typeof err.code !== 'number' ? err.message : '')
			});
		});
	});
}

function activate(context) {
	const output = vscode.window.createOutputChannel('OAKe Provenance');
	const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	statusBar.text = '$(shield) OAKe';
	statusBar.command = 'oake.captureActiveFile';
	statusBar.tooltip = 'Capture cryptographic provenance proof with OAKe';
	statusBar.show();

	context.subscriptions.push(output, statusBar);

	context.subscriptions.push(
		vscode.commands.registerCommand('oake.captureActiveFile', async (uri) => {
			const targetUri = uri || vscode.window.activeTextEditor?.document?.uri;
			if (!targetUri || targetUri.scheme !== 'file') {
				vscode.window.showWarningMessage('OAKe: open or select a local file first.');
				return;
			}
			const root = getWorkspaceRoot(targetUri);
			const { offline } = getConfig();
			const args = ['capture', targetUri.fsPath, '--source', 'editor', '--dir', root];
			if (offline) args.push('--offline');

			statusBar.text = '$(sync~spin) OAKe...';
			const res = await runOake(args, root);
			statusBar.text = '$(shield) OAKe';
			output.appendLine(res.stdout || res.stderr);
			if (res.code === 0) {
				vscode.window.showInformationMessage(`OAKe: captured proof for ${path.basename(targetUri.fsPath)}`);
			} else {
				output.show(true);
				vscode.window.showErrorMessage(`OAKe capture failed: ${res.stderr.trim() || 'see Output panel'}`);
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('oake.captureWorkspace', async () => {
			const root = getWorkspaceRoot();
			const { offline } = getConfig();
			const args = ['capture', root, '--source', 'editor', '--dir', root];
			if (offline) args.push('--offline');

			statusBar.text = '$(sync~spin) OAKe...';
			const res = await runOake(args, root);
			statusBar.text = '$(shield) OAKe';
			output.appendLine(res.stdout || res.stderr);
			if (res.code === 0) {
				vscode.window.showInformationMessage('OAKe: captured proofs for workspace.');
			} else {
				output.show(true);
				vscode.window.showErrorMessage(`OAKe workspace capture failed: ${res.stderr.trim() || 'see Output panel'}`);
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('oake.verifyBundle', async (uri) => {
			let bundleUri = uri;
			if (!bundleUri) {
				const picked = await vscode.window.showOpenDialog({
					canSelectMany: false,
					filters: { 'OAKe Proof Bundle': ['zip'] },
					openLabel: 'Verify OAKe Proof Bundle'
				});
				bundleUri = picked?.[0];
			}
			if (!bundleUri) return;

			const root = getWorkspaceRoot(bundleUri);
			const res = await runOake(['verify', bundleUri.fsPath, '--offline', '--json'], root);
			output.appendLine(res.stdout || res.stderr);
			output.show(true);

			try {
				const parsed = JSON.parse(res.stdout);
				const label = `${parsed.verdict}: ${path.basename(bundleUri.fsPath)}`;
				if (parsed.verdict === 'VERIFIED') {
					vscode.window.showInformationMessage(`OAKe ${label}`);
				} else if (parsed.verdict === 'INCOMPLETE') {
					vscode.window.showWarningMessage(`OAKe ${label} (${parsed.reason || 'incomplete'})`);
				} else {
					vscode.window.showErrorMessage(`OAKe ${label} (${parsed.reason || 'failed'})`);
				}
			} catch {
				vscode.window.showErrorMessage(`OAKe verify failed: ${res.stderr.trim() || 'invalid bundle'}`);
			}
		})
	);

	context.subscriptions.push(
		vscode.commands.registerCommand('oake.showLog', async () => {
			const root = getWorkspaceRoot();
			const res = await runOake(['log', '--dir', root], root);
			output.clear();
			output.appendLine(res.stdout || res.stderr);
			output.show(true);
		})
	);
}

function deactivate() {}

module.exports = { activate, deactivate };

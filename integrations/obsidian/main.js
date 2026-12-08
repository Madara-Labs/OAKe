'use strict';

const { execFile } = require('node:child_process');
const path = require('node:path');
const { Plugin, Notice } = require('obsidian');

class OakeProvenancePlugin extends Plugin {
	onload() {
		this.statusBarItem = this.addStatusBarItem();
		this.statusBarItem.setText('OAKe: ready');

		this.addCommand({
			id: 'oake-prove-active-note',
			name: 'Prove current note',
			callback: () => this.proveActiveNote()
		});

		this.addCommand({
			id: 'oake-prove-vault',
			name: 'Prove entire vault',
			callback: () => this.proveVault()
		});

		this.addCommand({
			id: 'oake-show-status',
			name: 'Show OAKe provenance status',
			callback: () => this.showStatus()
		});
	}

	getVaultBasePath() {
		const adapter = this.app.vault.adapter;
		if (!adapter || typeof adapter.getBasePath !== 'function') {
			throw new Error('OAKe requires a local filesystem Obsidian vault.');
		}
		return adapter.getBasePath();
	}

	runOake(args, cwd) {
		return new Promise((resolve, reject) => {
			execFile('oake', args, { cwd, timeout: 30_000 }, (err, stdout, stderr) => {
				if (err) {
					reject(new Error(stderr?.trim() || err.message));
					return;
				}
				resolve(stdout.trim());
			});
		});
	}

	async proveActiveNote() {
		try {
			const file = this.app.workspace.getActiveFile();
			if (!file) {
				new Notice('OAKe: open a note first.');
				return;
			}
			const vaultPath = this.getVaultBasePath();
			const absPath = path.join(vaultPath, file.path);
			this.statusBarItem.setText('OAKe: proving...');
			await this.runOake(['capture', absPath, '--source', 'editor', '--dir', vaultPath], vaultPath);
			this.statusBarItem.setText('OAKe: proven');
			new Notice(`OAKe: saved provenance proof for ${file.basename}`);
		} catch (err) {
			this.statusBarItem.setText('OAKe: error');
			new Notice(`OAKe error: ${err.message}`);
		}
	}

	async proveVault() {
		try {
			const vaultPath = this.getVaultBasePath();
			this.statusBarItem.setText('OAKe: proving vault...');
			await this.runOake(['capture', vaultPath, '--source', 'editor', '--dir', vaultPath], vaultPath);
			this.statusBarItem.setText('OAKe: vault proven');
			new Notice('OAKe: saved provenance proofs for vault.');
		} catch (err) {
			this.statusBarItem.setText('OAKe: error');
			new Notice(`OAKe error: ${err.message}`);
		}
	}

	async showStatus() {
		try {
			const vaultPath = this.getVaultBasePath();
			const out = await this.runOake(['status', '--offline', '--dir', vaultPath], vaultPath);
			new Notice(out || 'OAKe status retrieved.', 8000);
		} catch (err) {
			new Notice(`OAKe error: ${err.message}`);
		}
	}
}

module.exports = OakeProvenancePlugin;

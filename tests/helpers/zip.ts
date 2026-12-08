import zlib from 'node:zlib';

export function readZip(zip: Buffer): Map<string, Buffer> {
	const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
	let pos = zip.readUInt32LE(end + 16);
	const files = new Map<string, Buffer>();
	for (let i = 0; i < zip.readUInt16LE(end + 10); i++) {
		const n = zip.readUInt16LE(pos + 28);
		const at = zip.readUInt32LE(pos + 42);
		const start = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
		const data = zip.subarray(start, start + zip.readUInt32LE(pos + 20));
		files.set(zip.subarray(pos + 46, pos + 46 + n).toString(), zip.readUInt16LE(pos + 10) === 8 ? zlib.inflateRawSync(data) : data);
		pos += 46 + n + zip.readUInt16LE(pos + 30) + zip.readUInt16LE(pos + 32);
	}
	return files;
}

export function writeZip(files: Map<string, Buffer>): Buffer {
	const locals: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const [name, data] of files) {
		const n = Buffer.from(name);
		const crc = zlib.crc32(data) >>> 0;
		const l = Buffer.alloc(30);
		l.writeUInt32LE(0x04034b50, 0);
		l.writeUInt16LE(20, 4);
		l.writeUInt32LE(crc, 14);
		l.writeUInt32LE(data.length, 18);
		l.writeUInt32LE(data.length, 22);
		l.writeUInt16LE(n.length, 26);
		const c = Buffer.alloc(46);
		c.writeUInt32LE(0x02014b50, 0);
		c.writeUInt16LE(20, 4);
		c.writeUInt16LE(20, 6);
		c.writeUInt32LE(crc, 16);
		c.writeUInt32LE(data.length, 20);
		c.writeUInt32LE(data.length, 24);
		c.writeUInt16LE(n.length, 28);
		c.writeUInt32LE(offset, 42);
		locals.push(l, n, data);
		central.push(c, n);
		offset += 30 + n.length + data.length;
	}
	const cd = Buffer.concat(central);
	const e = Buffer.alloc(22);
	e.writeUInt32LE(0x06054b50, 0);
	e.writeUInt16LE(files.size, 8);
	e.writeUInt16LE(files.size, 10);
	e.writeUInt32LE(cd.length, 12);
	e.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cd, e]);
}

/** Rewrites a bundle's entry.json, keeping its other files. */
export function changeEntry(zip: Buffer, change: (entry: any) => void): Buffer {
	const files = readZip(zip);
	const entry = JSON.parse(files.get('entry.json')!.toString());
	change(entry);
	files.set('entry.json', Buffer.from(JSON.stringify(entry)));
	return writeZip(files);
}

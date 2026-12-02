import { SHARE_BYTES_MAX, SHARE_FILES_MAX } from '@mossgoblin/schema';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import {
  type Cleaner,
  type CopyInfo,
  type CopySweepStore,
  type ShareFilesStore,
  copyUploaded,
  removeShareCopies,
  shareFiles,
  sweepShareCopies,
  syncShareFiles,
} from './files';
import { sharpShareCopy } from './files-store';

const OWNER = 'u1';
const S = 'AbCdEfGhIjKlMnOpQrStUvWxYz012-_9';
const T = 'ZZCdEfGhIjKlMnOpQrStUvWxYz012-_9';
const dir = (id: string, uid = OWNER) => `users/${uid}/attachments/${id}`;

interface Obj {
  bytes: Uint8Array;
  generation: number;
  contentType?: string;
  metadata?: Record<string, string>;
}

/** Storage and Firestore in memory, with generations as Storage keeps them. */
class FakeStore implements ShareFilesStore {
  shares = new Map<string, { data: Record<string, unknown>; version: number }>();
  records = new Map<string, Record<string, unknown>>();
  objects = new Map<string, Obj>();
  private gen = 100;
  /** Called after each copy is written, to change the share under it. */
  onWrite?: () => void;

  setShare(id: string, data: Record<string, unknown>) {
    const version = (this.shares.get(id)?.version ?? 0) + 1;
    this.shares.set(id, { data: { owner: OWNER, noteId: 'n1', ...data }, version });
  }
  put(path: string, bytes: Uint8Array, record?: Record<string, unknown>) {
    this.objects.set(path, { bytes, generation: ++this.gen });
    const place = /^users\/([^/]+)\/attachments\/([^/]+)\//.exec(path);
    if (record && place) {
      this.records.set(`${place[1]}/${place[2]}`, { kind: 'image', path, ...record });
    }
  }
  copy(id: string, name: string) {
    return this.objects.get(`shares/${id}/f/${name}`);
  }
  names(id: string) {
    return [...this.objects.keys()]
      .filter((k) => k.startsWith(`shares/${id}/`))
      .map((k) => k.slice(`shares/${id}/`.length))
      .sort();
  }

  async share(id: string) {
    const s = this.shares.get(id);
    return s && { data: structuredClone(s.data), version: String(s.version) };
  }
  async attachment(uid: string, id: string) {
    return this.records.get(`${uid}/${id}`);
  }
  async source(path: string) {
    const o = this.objects.get(path);
    return o && { generation: String(o.generation), size: o.bytes.byteLength };
  }
  private at(path: string, generation: string) {
    const o = this.objects.get(path);
    if (!o || String(o.generation) !== generation) throw new Error('No such object');
    return o.bytes;
  }
  async head(path: string, generation: string, n: number) {
    return this.at(path, generation).slice(0, n);
  }
  async read(path: string, generation: string) {
    return this.at(path, generation);
  }
  async copies(id: string) {
    const found = new Map<string, CopyInfo>();
    for (const [k, o] of this.objects) {
      if (!k.startsWith(`shares/${id}/f/`)) continue;
      found.set(k.slice(`shares/${id}/f/`.length), {
        size: o.bytes.byteLength,
        attachmentId: o.metadata?.['attachmentId'],
        sourceGeneration: o.metadata?.['sourceGeneration'],
      });
    }
    return found;
  }
  async write(
    id: string,
    name: string,
    bytes: Uint8Array,
    contentType: string,
    metadata: Record<string, string>,
  ) {
    this.objects.set(`shares/${id}/f/${name}`, {
      bytes,
      contentType,
      metadata,
      generation: ++this.gen,
    });
    this.onWrite?.();
  }
  async remove(id: string, name: string) {
    this.objects.delete(`shares/${id}/f/${name}`);
  }
  async removeAll(id: string) {
    for (const k of [...this.objects.keys()]) {
      if (k.startsWith(`shares/${id}/`)) this.objects.delete(k);
    }
  }
  async sharesNaming(owner: string, attachmentId: string) {
    return [...this.shares]
      .filter(([, s]) => s.data['owner'] === owner)
      .filter(([, s]) => shareFiles(s.data['files']).some((f) => f?.attachmentId === attachmentId))
      .map(([id]) => id);
  }
}

/** A phone photo: landscape pixels turned by EXIF, with GPS in EXIF and in XMP. */
async function phonePhoto(width = 64, height = 48): Promise<Uint8Array> {
  return sharp({ create: { width, height, channels: 3, background: '#3a7a4c' } })
    .jpeg()
    .withExif({
      IFD0: { Make: 'Phone', Model: 'Camera' },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '51/1 30/1 0/1',
        GPSLongitudeRef: 'W',
        GPSLongitude: '0/1 7/1 0/1',
      },
    })
    .withXmp(
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
        '<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="51,30.0N"/>' +
        '</rdf:RDF></x:xmpmeta>',
    )
    .withIccProfile('p3')
    .withMetadata({ orientation: 6 })
    .toBuffer();
}

const png = (alpha: boolean) =>
  sharp({
    create: {
      width: 20,
      height: 10,
      channels: alpha ? 4 : 3,
      background: alpha ? { r: 1, g: 2, b: 3, alpha: 0.5 } : '#123456',
    },
  })
    .png()
    .toBuffer();

const GIF = Uint8Array.from(
  Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
);
/** The first bytes of a HEIC file: what the sniffer reads. */
const HEIC = Uint8Array.from([0, 0, 0, 0x18, ...Buffer.from('ftypheic'), 0, 0, 0, 0]);
const PDF = Uint8Array.from(Buffer.from('%PDF-1.7\n%%EOF'));

const image = (attachmentId: string) => ({ attachmentId, kind: 'image' as const });
const sync = (s: FakeStore, clean: Cleaner = sharpShareCopy, owner: string | undefined = OWNER) =>
  syncShareFiles(s, clean, S, owner);

describe('shareFiles: the files a share names, read defensively', () => {
  it('parses each entry on its own, a refused one leaving its place', () => {
    const files = shareFiles([
      image('a1'),
      { attachmentId: '', kind: 'image' },
      { attachmentId: 'a3', kind: 'video' },
      { attachmentId: 'a/4', kind: 'image' },
      { attachmentId: 'a5', kind: 'pdf', name: 'x'.repeat(201) },
      'a6',
      { attachmentId: 'a7', kind: 'pdf', name: 'menu.pdf' },
    ]);
    expect(files).toEqual([
      image('a1'),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { attachmentId: 'a7', kind: 'pdf', name: 'menu.pdf' },
    ]);
  });

  it('reads a value that is not a list as naming none, and at most the cap', () => {
    expect(shareFiles({ 0: image('a1') })).toEqual([]);
    expect(shareFiles(undefined)).toEqual([]);
    const many = Array.from({ length: SHARE_FILES_MAX + 3 }, (_, i) => image(`a${i}`));
    expect(shareFiles(many)).toHaveLength(SHARE_FILES_MAX);
  });
});

describe('syncShareFiles (2026-12-02, #374)', () => {
  it('copies a phone photo with no location or other metadata, upright', async () => {
    const s = new FakeStore();
    const original = await phonePhoto();
    const before = await sharp(original).metadata();
    // The GPS IFD's pointer tag, 0x8825, in either byte order.
    const gps = (exif: Buffer) =>
      exif.includes(Buffer.from([0x88, 0x25])) || exif.includes(Buffer.from([0x25, 0x88]));
    expect(gps(before.exif!)).toBe(true);
    expect(before.xmpAsString).toContain('GPSLatitude');
    expect(before.xmp).toBeDefined();
    expect(before.icc).toBeDefined();
    expect(before.orientation).toBe(6);
    s.put(`${dir('a1')}/IMG_0001.jpg`, original, {});
    s.setShare(S, { files: [image('a1')] });

    expect(await sync(s)).toEqual({ copied: 1, kept: 0, removed: 0, skipped: 0 });
    const copy = s.copy(S, '1')!;
    expect(copy.contentType).toBe('image/jpeg');
    const meta = await sharp(copy.bytes).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.iptc).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(meta.orientation).toBeUndefined();
    // Turned upright: the EXIF said a quarter turn.
    expect([meta.width, meta.height]).toEqual([48, 64]);
    // Nor anywhere in the bytes: no EXIF or XMP block, no file name.
    const text = Buffer.from(copy.bytes).toString('latin1');
    for (const mark of ['Exif', 'GPS', 'xmpmeta', 'Phone', 'IMG_0001']) {
      expect(text).not.toContain(mark);
    }
    expect(copy.metadata).toEqual({
      attachmentId: 'a1',
      sourceGeneration: String(s.objects.get(`${dir('a1')}/IMG_0001.jpg`)!.generation),
    });
  });

  it('makes a large photo at most 2400 px on its longer side', async () => {
    const s = new FakeStore();
    s.put(
      `${dir('a1')}/wide.jpg`,
      await sharp({ create: { width: 3000, height: 600, channels: 3, background: '#fff' } })
        .jpeg()
        .toBuffer(),
      {},
    );
    s.setShare(S, { files: [image('a1')] });
    await sync(s);
    const meta = await sharp(s.copy(S, '1')!.bytes).metadata();
    expect([meta.width, meta.height]).toEqual([2400, 480]);
  });

  it('keeps transparency as WebP, makes an opaque PNG a JPEG, and copies a GIF as it is', async () => {
    const s = new FakeStore();
    s.put(`${dir('a1')}/clear.png`, await png(true), {});
    s.put(`${dir('a2')}/flat.png`, await png(false), {});
    s.put(`${dir('a3')}/move.gif`, GIF, {});
    s.setShare(S, { files: [image('a1'), image('a2'), image('a3')] });
    expect(await sync(s)).toMatchObject({ copied: 3 });
    expect(s.copy(S, '1')!.contentType).toBe('image/webp');
    expect((await sharp(s.copy(S, '1')!.bytes).metadata()).hasAlpha).toBe(true);
    expect(s.copy(S, '2')!.contentType).toBe('image/jpeg');
    expect(s.copy(S, '3')!.contentType).toBe('image/gif');
    expect(Buffer.from(s.copy(S, '3')!.bytes)).toEqual(Buffer.from(GIF));
  });

  it('leaves out HEIC, a PDF (step 5), bytes that are not a photo, and an unreadable photo', async () => {
    const s = new FakeStore();
    s.put(`${dir('a1')}/p.heic`, HEIC, {});
    s.put(`${dir('a2')}/menu.pdf`, PDF, { kind: 'pdf' });
    s.put(`${dir('a3')}/fake.jpg`, PDF, {});
    s.put(`${dir('a4')}/broken.jpg`, Uint8Array.from([0xff, 0xd8, 0xff, 0, 1, 2]), {});
    s.put(`${dir('a5')}/ok.gif`, GIF, {});
    s.setShare(S, {
      files: [
        image('a1'),
        { attachmentId: 'a2', kind: 'pdf', name: 'menu.pdf' },
        image('a2'),
        image('a3'),
        image('a4'),
        image('a5'),
      ],
    });
    const warned: string[] = [];
    const report = await syncShareFiles(s, sharpShareCopy, S, OWNER, undefined, (m) =>
      warned.push(m),
    );
    expect(report).toEqual({ copied: 1, kept: 0, removed: 0, skipped: 5 });
    expect(s.names(S)).toEqual(['f/6']);
    expect(warned).toContain('a photo could not be copied');
  });

  it('acts only for the deployment’s owner', async () => {
    const s = new FakeStore();
    s.put(`${dir('a1', 'u2')}/x.gif`, GIF, {});
    s.setShare(S, { owner: 'u2', files: [image('a1')] });
    expect(await sync(s)).toBe('not-owner');
    expect(await sync(s, sharpShareCopy, undefined)).toBe('not-owner');
    expect(s.names(S)).toEqual([]);
  });

  it('copies only from the owner’s own attachment, at a path in its own folder', async () => {
    const s = new FakeStore();
    // A stranger's photo, and the owner's other attachment.
    s.put(`${dir('a9', 'u2')}/theirs.gif`, GIF);
    s.put(`${dir('a8')}/other.gif`, GIF);
    s.records.set(`${OWNER}/a1`, { kind: 'image', path: `${dir('a9', 'u2')}/theirs.gif` });
    s.records.set(`${OWNER}/a2`, { kind: 'image', path: `${dir('a8')}/other.gif` });
    s.records.set(`${OWNER}/a3`, { kind: 'image', path: `${dir('a3')}/deeper/x.gif` });
    s.records.set(`${OWNER}/a4`, { kind: 'image', path: 'shares/x/f/1' });
    // A share naming the stranger's attachment id reads the owner's record, not theirs.
    s.put(`${dir('a7', 'u2')}/theirs.gif`, GIF, {});
    s.setShare(S, { files: ['a1', 'a2', 'a3', 'a4', 'a7'].map(image) });
    // A copy made before of a file now refused goes.
    s.objects.set(`shares/${S}/f/2`, {
      bytes: GIF,
      generation: 1,
      metadata: { attachmentId: 'a2', sourceGeneration: '1' },
    });
    expect(await sync(s)).toEqual({ copied: 0, kept: 0, removed: 1, skipped: 5 });
    expect(s.names(S)).toEqual([]);
  });

  it('drops a refused entry and keeps the rest at their numbers', async () => {
    const s = new FakeStore();
    s.put(`${dir('a1')}/x.gif`, GIF, {});
    s.put(`${dir('a3')}/z.gif`, GIF, {});
    s.setShare(S, { files: [image('a1'), { attachmentId: 'a2', kind: 'sound' }, image('a3')] });
    expect(await sync(s)).toEqual({ copied: 2, kept: 0, removed: 0, skipped: 1 });
    expect(s.names(S)).toEqual(['f/1', 'f/3']);
  });

  it('does nothing twice, re-copies a replaced original, and removes what is no longer named', async () => {
    const s = new FakeStore();
    const copies: number[] = [];
    const counting: Cleaner = async (bytes, type) => {
      copies.push(bytes.byteLength);
      return sharpShareCopy(bytes, type);
    };
    s.put(`${dir('a1')}/x.jpg`, await phonePhoto(), {});
    s.put(`${dir('a2')}/y.jpg`, await phonePhoto(30, 20), {});
    s.setShare(S, { files: [image('a1'), image('a2')] });
    expect(await sync(s, counting)).toMatchObject({ copied: 2 });
    // Retried, or woken again by a write that changed nothing here.
    expect(await sync(s, counting)).toEqual({ copied: 0, kept: 2, removed: 0, skipped: 0 });
    expect(copies).toHaveLength(2);

    // The photo replaced in the note (a new generation): copied again.
    s.put(`${dir('a2')}/y.jpg`, await phonePhoto(40, 20));
    expect(await sync(s, counting)).toEqual({ copied: 1, kept: 1, removed: 0, skipped: 0 });

    // Another photo now in the first place: the old copy is replaced.
    s.put(`${dir('a3')}/z.gif`, GIF, {});
    s.setShare(S, { files: [image('a3')] });
    expect(await sync(s, counting)).toEqual({ copied: 1, kept: 0, removed: 1, skipped: 0 });
    expect(s.copy(S, '1')!.metadata?.['attachmentId']).toBe('a3');

    // No files at all, or not a list: every copy goes.
    s.setShare(S, { files: 'nonsense' });
    expect(await sync(s)).toEqual({ copied: 0, kept: 0, removed: 1, skipped: 0 });
    expect(s.names(S)).toEqual([]);
  });

  it('keeps a copy made before while its original is gone, until Update names another', async () => {
    const s = new FakeStore();
    s.put(`${dir('a1')}/x.gif`, GIF, {});
    s.setShare(S, { files: [image('a1')] });
    await sync(s);
    s.objects.delete(`${dir('a1')}/x.gif`);
    s.records.delete(`${OWNER}/a1`);
    expect(await sync(s)).toEqual({ copied: 0, kept: 1, removed: 0, skipped: 0 });
  });

  it('stops at the share’s byte cap, earlier files first', async () => {
    const s = new FakeStore();
    const third = Math.floor(SHARE_BYTES_MAX / 3) + 1;
    const big: Cleaner = async () => ({ bytes: new Uint8Array(third), contentType: 'image/jpeg' });
    for (const id of ['a1', 'a2', 'a3', 'a4'])
      s.put(`${dir(id)}/x.jpg`, await phonePhoto(8, 8), {});
    s.setShare(S, { files: ['a1', 'a2', 'a3', 'a4'].map(image) });
    expect(await sync(s, big)).toEqual({ copied: 2, kept: 0, removed: 0, skipped: 2 });
    expect(s.names(S)).toEqual(['f/1', 'f/2']);
  });

  it('waits for a photo still uploading, and copies it once it lands', async () => {
    const s = new FakeStore();
    // The record has reached the server; the file has not.
    s.records.set(`${OWNER}/a1`, { kind: 'image', path: `${dir('a1')}/x.jpg` });
    s.setShare(S, { files: [image('a1')] });
    s.setShare(T, { files: [image('a1')] });
    expect(await sync(s)).toEqual({ copied: 0, kept: 0, removed: 0, skipped: 1 });

    s.put(`${dir('a1')}/x.jpg`, await phonePhoto());
    expect(await copyUploaded(s, sharpShareCopy, OWNER, `${dir('a1')}/x.jpg`)).toBe(2);
    expect(s.names(S)).toEqual(['f/1']);
    expect(s.names(T)).toEqual(['f/1']);
    expect((await sharp(s.copy(T, '1')!.bytes).metadata()).exif).toBeUndefined();
  });

  it('copies an upload whose record has not reached the server, from its own folder only', async () => {
    const s = new FakeStore();
    s.setShare(S, { files: [image('a1')] });
    s.put(`${dir('a1')}/x.gif`, GIF);
    expect(await copyUploaded(s, sharpShareCopy, OWNER, `${dir('a1')}/x.gif`)).toBe(1);
    expect(s.names(S)).toEqual(['f/1']);
    // Not the owner's upload, or not an attachment: nothing is read.
    expect(await copyUploaded(s, sharpShareCopy, OWNER, `${dir('a1', 'u2')}/x.gif`)).toBe(0);
    expect(await copyUploaded(s, sharpShareCopy, undefined, `${dir('a1')}/x.gif`)).toBe(0);
    expect(await copyUploaded(s, sharpShareCopy, OWNER, `shares/${S}/f/1`)).toBe(0);
  });

  it('from an upload, re-encodes only that photo', async () => {
    const s = new FakeStore();
    const seen: number[] = [];
    const counting: Cleaner = async (bytes, type) => {
      seen.push(bytes.byteLength);
      return sharpShareCopy(bytes, type);
    };
    const a = await phonePhoto(10, 10);
    const b = await phonePhoto(12, 12);
    s.put(`${dir('a1')}/x.jpg`, a, {});
    s.put(`${dir('a2')}/y.jpg`, b, {});
    s.setShare(S, { files: [image('a1'), image('a2')] });
    await copyUploaded(s, counting, OWNER, `${dir('a2')}/y.jpg`);
    expect(seen).toEqual([b.byteLength]);
    expect(s.names(S)).toEqual(['f/2']);
  });

  it('copies again from what a share says when it changed during the copy', async () => {
    const s = new FakeStore();
    s.put(`${dir('a1')}/x.gif`, GIF, {});
    s.put(`${dir('a2')}/y.gif`, GIF, {});
    s.setShare(S, { files: [image('a1')] });
    let once = false;
    s.onWrite = () => {
      if (once) return;
      once = true;
      s.setShare(S, { files: [image('a2')] });
    };
    await sync(s);
    expect(s.copy(S, '1')!.metadata?.['attachmentId']).toBe('a2');
  });

  it('removes every copy of a share that is gone, however it was woken', async () => {
    const s = new FakeStore();
    s.objects.set(`shares/${S}/f/1`, { bytes: GIF, generation: 1 });
    s.objects.set(`shares/${T}/f/1`, { bytes: GIF, generation: 1 });
    expect(await sync(s)).toBe('gone');
    expect(s.names(S)).toEqual([]);
    expect(s.names(T)).toEqual(['f/1']);

    // Deleted while copying: what was written is removed.
    s.put(`${dir('a1')}/x.gif`, GIF, {});
    s.setShare(S, { files: [image('a1')] });
    s.onWrite = () => s.shares.delete(S);
    expect(await sync(s)).toBe('gone');
    expect(s.names(S)).toEqual([]);
  });
});

describe('removeShareCopies', () => {
  it('removes one share’s prefix, and never one that is not a share id', async () => {
    const s = new FakeStore();
    s.objects.set(`shares/${S}/f/1`, { bytes: GIF, generation: 1 });
    s.objects.set(`shares/${T}/f/1`, { bytes: GIF, generation: 1 });
    expect(await removeShareCopies(s, '')).toBe(false);
    expect(await removeShareCopies(s, '../x')).toBe(false);
    expect(await removeShareCopies(s, S)).toBe(true);
    expect(s.names(S)).toEqual([]);
    expect(s.names(T)).toEqual(['f/1']);
  });
});

describe('sweepShareCopies', () => {
  it('removes the copies of shares that are gone, page by page', async () => {
    const pages = [{ ids: [S, 'not-an-id'], next: 'p2' }, { ids: [T] }];
    const removed: string[] = [];
    const store: CopySweepStore = {
      prefixes: async (token) => (token === 'p2' ? pages[1] : pages[0]),
      existing: async (ids) => new Set(ids.filter((id) => id === T)),
      removeAll: async (id) => void removed.push(id),
    };
    expect(await sweepShareCopies(store)).toEqual({ looked: 2, removed: 1 });
    expect(removed).toEqual([S]);
  });
});

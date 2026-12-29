'use strict';

const assert = require('assert');
const { normalizeMessagesUpsert, extractAlbumMeta, extractAlbumContext } = require('../src/evolution/normalize');
const { createAlbumStore } = require('../src/evolution/albumStore');

function makePayload(data) {
  return { event: 'messages.upsert', instance: 'aulia-toko', data };
}

const PN = '6287887733207@s.whatsapp.net';

// 1. albumMessage membawa metadata jumlah dan tetap dilewati sebagai wadah
const albumRes = normalizeMessagesUpsert(makePayload({
  key: { id: 'AC3132C5AF7B854B0EF8AE619A3F8417', remoteJid: PN, fromMe: false },
  message: {
    albumMessage: { expectedImageCount: 3, expectedVideoCount: 1 },
    messageContextInfo: {},
  },
  messageType: 'albumMessage',
  messageTimestamp: 1798464397,
}));
assert.strictEqual(albumRes.ok, false);
assert.strictEqual(albumRes.skip, true);
assert.deepStrictEqual(albumRes.albumMeta, {
  albumId: 'AC3132C5AF7B854B0EF8AE619A3F8417',
  expectedCount: 4,
});

// 2. Foto anak album (associationType 1, bentuk nyata dari aulia7)
const childRes = normalizeMessagesUpsert(makePayload({
  key: { id: 'ACC9C48BA8FCE01DD910C772E44FF20C', remoteJid: PN, fromMe: false },
  message: {
    imageMessage: { mimetype: 'image/jpeg', caption: 'Print ukuran 10R' },
    messageContextInfo: {
      messageAssociation: {
        associationType: 1,
        parentMessageKey: {
          remoteJid: '251380241588360@lid',
          fromMe: true,
          id: 'AC3132C5AF7B854B0EF8AE619A3F8417',
        },
      },
    },
  },
  messageType: 'imageMessage',
  messageTimestamp: 1798464398,
}));
assert.strictEqual(childRes.ok, true);
assert.strictEqual(childRes.event.messageType, 'image');
assert.strictEqual(childRes.event.text, 'Print ukuran 10R');
assert.deepStrictEqual(childRes.event.extra, {
  kind: 'album_item',
  album_id: 'AC3132C5AF7B854B0EF8AE619A3F8417',
});

// 3. Foto biasa tanpa messageAssociation (mis. "Foto Copi ukuran 4R") -> extra null
const singleRes = normalizeMessagesUpsert(makePayload({
  key: { id: 'AC3FDED511424E4E5410C6950B83E8F3', remoteJid: PN, fromMe: false },
  message: {
    imageMessage: { mimetype: 'image/jpeg', caption: 'Foto Copi ukuran 4R' },
    messageContextInfo: { threadId: [], deviceListMetadataVersion: 2 },
  },
  messageType: 'imageMessage',
  messageTimestamp: 1798464401,
}));
assert.strictEqual(singleRes.ok, true);
assert.strictEqual(singleRes.event.extra, null);

// 4. associationType 10 (HD companion) bukan item album (type 1)
assert.strictEqual(
  extractAlbumContext({}, {
    messageContextInfo: {
      messageAssociation: {
        associationType: 10,
        parentMessageKey: { id: 'AC2D9D5422E636DFEC499F8967637581' },
      },
    },
  }),
  null
);

// 5. album_id tidak valid ditolak aman
assert.strictEqual(
  extractAlbumContext({}, {
    messageContextInfo: {
      messageAssociation: {
        associationType: 1,
        parentMessageKey: { id: 'bad id with spaces;drop' },
      },
    },
  }),
  null
);

// 6. extractAlbumMeta aman bila tanpa count
assert.deepStrictEqual(
  extractAlbumMeta({ id: 'ALB-NO-COUNT' }, { albumMessage: {} }),
  { albumId: 'ALB-NO-COUNT', expectedCount: null }
);

// 7. albumStore menghormati TTL dan batas entri
let fakeNow = 1000;
const store = createAlbumStore({ ttlMs: 5000, maxEntries: 2, now: () => fakeNow });
store.rememberAlbum('A1', 3);
store.rememberAlbum('A2', 5);
assert.strictEqual(store.getExpectedCount('A1'), 3);
assert.strictEqual(store.getExpectedCount('A2'), 5);
store.rememberAlbum('A3', 2);
assert.strictEqual(store.getExpectedCount('A1'), null, 'entri tertua terhapus saat lewat batas');
assert.strictEqual(store.getExpectedCount('A3'), 2);
fakeNow = 7000;
assert.strictEqual(store.getExpectedCount('A3'), null, 'entri kedaluwarsa mengembalikan null');

// 8. extractAlbumMeta mendukung protobuf Long object ({ low, high })
assert.deepStrictEqual(
  extractAlbumMeta({ id: 'ALB-LONG' }, {
    albumMessage: { expectedImageCount: { low: 4, high: 0 }, expectedVideoCount: { low: 2, high: 0 } },
  }),
  { albumId: 'ALB-LONG', expectedCount: 6 }
);

// 9. messageContextInfo dalam tanpa messageAssociation tidak menutupi record.messageContextInfo
assert.deepStrictEqual(
  extractAlbumContext(
    {
      messageContextInfo: {
        messageAssociation: {
          associationType: 1,
          parentMessageKey: { id: 'ALB-OUTER-123' },
        },
      },
    },
    {
      imageMessage: { mimetype: 'image/jpeg' },
      messageContextInfo: { messageSecret: 'abc' },
    }
  ),
  { albumId: 'ALB-OUTER-123' }
);

console.log('test-album-metadata: ALL PASSED (9/9)');

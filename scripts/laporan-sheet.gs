/**
 * Laporan Bulanan Warkopsaja — Google Sheet yang terisi sendiri dari app.
 *
 * Dipasang di Google Sheet lewat Ekstensi → Apps Script (lihat langkah di
 * laporan_sheet_migration.sql). Setiap 5 menit, dan setiap kali sheet dibuka,
 * skrip ini memanggil fungsi baca-saja public.laporan_sheet() di Supabase,
 * menulis data mentah ke tab tersembunyi "Data" dan "Rincian", lalu tab
 * Ringkasan dan tab per bulan menghitung dari situ dengan rumus.
 *
 * Rumus uang sama dengan src/model.js (entryDayTotals):
 *   untung   = penjualan produk + setoran voucher − gaji − pengeluaran + cash masuk
 *   kas toko = untung − ke kas pemilik
 *
 * __KUNCI__ diganti kunci rahasia saat dipasang. Jangan commit versi berkunci.
 */

const SUPABASE_URL = '__URL__';
const ANON_KEY = '__ANON__';
const KUNCI = '__KUNCI__';
const MULAI = '2026-12';          // bulan pertama laporan; data sebelum ini hanya untuk saldo pembuka
const CUTOFF = '2026-05-01';      // voucher toko dihitung mulai tanggal ini (sama dengan app)
const ZONA = 'Asia/Makassar';

const PRODUK_BAWAAN = [['vietnam', 'Kopi Vietnam Drip'], ['teh', 'Teh'], ['kopilain', 'Kopi Lain'],
  ['esaren', 'Es Kopi Gula Aren'], ['escaramel', 'Es Kopi Caramel'], ['v2k', 'Voucher 2000'],
  ['v10k', 'Paket Mingguan Lite'], ['v1bln', 'Paket Bulanan'], ['ps4', 'PS4 (1 Jam)']];
const TOKO_BAWAAN = [['dadi', 'Dadi'], ['dio', 'Dio'], ['hrahim', 'H Rahim'], ['anci', 'Anci'], ['nahrul', 'Nahrul']];
const TARIF_BAWAAN = [{ sejak: '2026-05-01', harga: 2000, komisi: 500, gaji: 500 }];

const W = {
  teal: '#0F766E', tealTua: '#134E4A', tealMuda: '#CCFBF1', tealPucat: '#F0FDFA',
  abu: '#F8FAFC', garis: '#E2E8F0', abuTeks: '#64748B', abuTua: '#334155', merah: '#B91C1C', pudar: '#A0AEC0',
};
const RP = '#,##0;[Red]-#,##0;"–"';
const QTY = '#,##0;[Red]-#,##0;""';
const TGL = 'd mmm yyyy';
const BULAN = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];
const BLN = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const HARI = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

// ================= Menu & pemicu =================

function onOpen() {
  SpreadsheetApp.getUi().createMenu('Warkopsaja')
    .addItem('Perbarui sekarang', 'perbaruiDariMenu')
    .addItem('Bangun ulang tampilan', 'bangunUlang')
    .addToUi();
}

/** Jalankan SEKALI dari editor Apps Script: memasang pemicu dan membangun semua tab. */
function pasang() {
  const ss = SpreadsheetApp.getActive();
  ss.setSpreadsheetTimeZone(ZONA);
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('perbarui').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('perbarui').forSpreadsheet(ss).onOpen().create();
  bangunUlang();
}

function perbaruiDariMenu() {
  perbarui();
  SpreadsheetApp.getActive().toast('Data terbaru dari app sudah masuk.', 'Warkopsaja', 4);
}

function perbarui() {
  const kunci = LockService.getDocumentLock();
  if (!kunci.tryLock(30000)) return;
  const ss = SpreadsheetApp.getActive();
  try {
    const d = olahData(ambil());
    tulisData(ss, d);
    pastikanTab(ss, d, false);
  } catch (e) {
    catatGagal(ss, e);
    throw e;
  } finally {
    kunci.releaseLock();
  }
}

/** Hapus semua tab tampilan lalu bangun lagi dari nol (data tidak hilang: data ada di app). */
function bangunUlang() {
  const kunci = LockService.getDocumentLock();
  kunci.waitLock(30000);
  const ss = SpreadsheetApp.getActive();
  try {
    const d = olahData(ambil());
    tulisData(ss, d);
    const sementara = ss.getSheetByName('_sementara') || ss.insertSheet('_sementara');
    // Ganti nama dulu baru hapus, lalu flush: membuat tab bernama sama tepat
    // sesudah tab lamanya dihapus bisa membuat layanan Spreadsheet gagal.
    const buang = ss.getSheets().filter(s => ['Data', 'Rincian', '_sementara'].indexOf(s.getName()) < 0);
    buang.forEach((s, i) => s.setName('_hapus' + i + '_' + Date.now()));
    SpreadsheetApp.flush();
    buang.forEach(s => ss.deleteSheet(s));
    SpreadsheetApp.flush();
    pastikanTab(ss, d, true);
    SpreadsheetApp.flush();
    try { ss.deleteSheet(sementara); } catch (e) { /* tertinggal: boleh dihapus manual */ }
  } catch (e) {
    catatGagal(ss, e);
    throw e;
  } finally {
    kunci.releaseLock();
  }
}

// ================= Ambil & olah data =================

function ambil() {
  const res = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/rpc/laporan_sheet', {
    method: 'post',
    contentType: 'application/json',
    headers: { apikey: ANON_KEY, Authorization: 'Bearer ' + ANON_KEY },
    payload: JSON.stringify({ kunci: KUNCI }),
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    throw new Error('Supabase menjawab ' + res.getResponseCode() + ': ' + res.getContentText().slice(0, 300));
  }
  return JSON.parse(res.getContentText());
}

/**
 * Data mentah → baris per hari dan baris rincian. Fungsi murni (tanpa
 * SpreadsheetApp) supaya bisa diuji di luar Google.
 *   hari:    [tgl, produkQty, drop, laku, penjProduk, setoranVoucher, gaji, pengeluaran, cashMasuk, kePemilik, catatan]
 *   rincian: [tgl, jenis, nama, jumlah, drop, laku]   jenis: Pengeluaran | Ke pemilik | Cash masuk | Produk | Toko
 */
function olahData(raw) {
  const cfg = raw.config || {};
  const kat = cfg.katalog && Array.isArray(cfg.katalog.produk) ? cfg.katalog : null;
  const produk = kat ? kat.produk.map(p => [p.id, p.name]) : PRODUK_BAWAAN;
  const toko = kat ? kat.toko.map(t => [t.id, t.name]) : TOKO_BAWAAN;
  const tarif = kat && kat.tarif && kat.tarif.length ? kat.tarif : TARIF_BAWAAN;
  const namaProduk = {};
  produk.forEach(p => { namaProduk[p[0]] = p[1]; });
  const tarifDi = tgl => {
    let t = tarif[0];
    tarif.forEach(x => { if (x.sejak <= tgl && x.sejak >= t.sejak) t = x; });
    return t;
  };
  const angka = v => Number(v) || 0;
  const rapi = s => { s = String(s || '').trim().toLowerCase(); return s ? s[0].toUpperCase() + s.slice(1) : ''; };

  const vt = {};
  (raw.voucher_toko || []).forEach(r => { (vt[r.date] = vt[r.date] || {})[r.toko_id] = r; });
  const entries = {};
  (raw.entries || []).forEach(e => { entries[e.date] = e; });
  const semua = {};
  Object.keys(entries).forEach(t => { semua[t] = 1; });
  Object.keys(vt).forEach(t => { if (t >= CUTOFF) semua[t] = 1; });

  const hari = [], rincian = [];
  Object.keys(semua).sort().forEach(tgl => {
    const e = entries[tgl] || {};
    const tf = tarifDi(tgl);
    const setoran = tf.harga - tf.komisi;
    const r = [];               // rincian hari ini, ditambahkan kalau harinya berisi
    const catatan = [], catToko = [];
    let drop = 0, laku = 0, lakuPemilik = 0, keluar = 0, cash = 0, setor = 0, qty = 0;

    if (tgl >= CUTOFF) {
      toko.forEach(([id, nama]) => {
        const v = (vt[tgl] || {})[id];
        if (!v) return;
        const dq = angka(v.drop_qty), lq = angka(v.laku_qty);
        drop += dq; laku += lq;
        if (v.ke_pemilik) lakuPemilik += lq;
        if (!dq && !lq) return;
        r.push([tgl, 'Toko', nama, lq * setoran, dq, lq]);
        if (v.ke_pemilik && lq) r.push([tgl, 'Ke pemilik', 'Voucher ' + nama + ' (langsung ke pemilik)', lq * setoran, '', '']);
        const b = [];
        if (lq) b.push('laku ' + lq + (v.ke_pemilik ? ' → pemilik' : ''));
        if (dq) b.push('drop ' + dq);
        catToko.push(nama + ': ' + b.join(', '));
      });
    }
    (e.expenses || []).forEach(x => {
      const jml = angka(x.amount), ket = String(x.desc || '').trim();
      if (!jml) return;   // baris bernilai 0 tidak mengubah apa pun
      if (x.type === 'cashin') {
        cash += jml;
        r.push([tgl, 'Cash masuk', rapi(ket) || 'Cash masuk', jml, '', '']);
        catatan.push('cash masuk: ' + (ket || '-') + ' ' + rupiah(jml));
      } else if (x.type === 'setor') {
        setor += jml;
        r.push([tgl, 'Ke pemilik', ket || 'Setor ke pemilik', jml, '', '']);
        catatan.push('ke pemilik: ' + (ket || '-') + ' ' + rupiah(jml));
      } else {
        keluar += jml;
        r.push([tgl, 'Pengeluaran', rapi(ket) || 'Tanpa keterangan', jml, '', '']);
        catatan.push((ket || 'tanpa keterangan').toLowerCase() + ' ' + rupiah(jml));
      }
    });
    const q = e.quantities || {};
    Object.keys(q).forEach(id => {
      const n = angka(q[id]);
      if (!n) return;
      qty += n;
      r.push([tgl, 'Produk', namaProduk[id] || id, n, '', '']);
    });
    const penj = angka(e.total_penjualan);
    const gaji = angka(e.gaji) + laku * tf.gaji;
    if (!(penj || gaji || keluar || cash || setor || drop || laku)) return;
    hari.push([tgl, qty, drop, laku, penj, laku * setoran, gaji, keluar, cash,
      setor + lakuPemilik * setoran, catatan.concat(catToko).join('; ')]);
    r.forEach(x => rincian.push(x));
  });
  return { saldoAwal: angka(cfg.saldo_awal), toko: toko.map(t => t[1]), hari: hari, rincian: rincian };
}

function rupiah(n) {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// ================= Tab data (tersembunyi) =================

// Tanggal ditulis sebagai nomor seri spreadsheet, bukan objek Date, supaya
// tidak bergeser sehari karena beda zona waktu skrip dan sheet.
function seri(tgl) {
  const p = tgl.split('-').map(Number);
  return (Date.UTC(p[0], p[1] - 1, p[2]) - Date.UTC(1899, 11, 30)) / 86400000;
}
const kodeBulan = tgl => Number(tgl.slice(0, 4)) * 100 + Number(tgl.slice(5, 7));   // 202612

function tulisData(ss, d) {
  const data = siapkanTab(ss, 'Data', ['Tanggal', 'Bulan', 'Produk Terjual', 'Voucher Drop', 'Voucher Laku',
    'Penjualan Produk', 'Setoran Voucher', 'Gaji', 'Pengeluaran', 'Cash Masuk', 'Ke Pemilik', 'Catatan']);
  isiTab(data, d.hari.map(h => [seri(h[0]), kodeBulan(h[0])].concat(h.slice(1))), 12);
  data.getRange('N1:O4').setValues([
    ['Diperbarui', waktuSekarang()], ['Saldo awal app', d.saldoAwal], ['Status', 'OK'], ['Pesan', ''],
  ]);
  const rinc = siapkanTab(ss, 'Rincian', ['Tanggal', 'Bulan', 'Jenis', 'Nama', 'Jumlah', 'Drop', 'Laku']);
  isiTab(rinc, d.rincian.map(x => [seri(x[0]), kodeBulan(x[0])].concat(x.slice(1))), 7);
  SpreadsheetApp.flush();
}

function siapkanTab(ss, nama, kepala) {
  let sh = ss.getSheetByName(nama);
  if (sh) return sh;
  sh = ss.insertSheet(nama, ss.getSheets().length);
  sh.getRange(1, 1, 1, kepala.length).setValues([kepala]).setFontWeight('bold');
  sh.getRange('A:A').setNumberFormat(TGL);
  sh.setFrozenRows(1);
  if (ss.getSheets().filter(s => !s.isSheetHidden()).length > 1) sh.hideSheet();
  return sh;
}

function isiTab(sh, baris, lebar) {
  const akhir = sh.getLastRow();
  if (akhir > 1) sh.getRange(2, 1, akhir - 1, lebar).clearContent();
  if (baris.length) sh.getRange(2, 1, baris.length, lebar).setValues(baris);
}

function waktuSekarang() {
  const s = Utilities.formatDate(new Date(), ZONA, 'd|M|yyyy|HH:mm').split('|');
  return s[0] + ' ' + BLN[Number(s[1]) - 1] + ' ' + s[2] + ', ' + s[3] + ' WITA';
}

function catatGagal(ss, e) {
  const data = ss.getSheetByName('Data');
  if (data) data.getRange('N3:O4').setValues([['Status', 'GAGAL ' + waktuSekarang()], ['Pesan', String((e && e.message) || e)]]);
}

// ================= Tab bulanan =================

const namaTab = k => BLN[Number(k.slice(5)) - 1] + ' ' + k.slice(0, 4);
const namaBulan = k => BULAN[Number(k.slice(5)) - 1] + ' ' + k.slice(0, 4);
const jumlahHari = k => new Date(Number(k.slice(0, 4)), Number(k.slice(5)), 0).getDate();

function daftarBulan(d) {
  let akhir = Utilities.formatDate(new Date(), ZONA, 'yyyy-MM');
  d.hari.forEach(h => { if (h[0].slice(0, 7) > akhir) akhir = h[0].slice(0, 7); });
  const out = [];
  let y = Number(MULAI.slice(0, 4)), m = Number(MULAI.slice(5));
  for (;;) {
    const k = y + '-' + String(m).padStart(2, '0');
    if (k > akhir) break;
    out.push(k);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

// Rumus ditulis dengan koma sebagai pemisah. Sheet berlocale Indonesia
// memakai titik koma, jadi selama tab dibangun locale dipindah ke en_US,
// lalu dikembalikan. Rumus yang sudah tersimpan ikut tampil dengan pemisah
// locale asal; angka dan tanggal tidak berubah.
function denganLocaleInggris(ss, fn) {
  const asal = ss.getSpreadsheetLocale();
  const pindah = asal !== 'en_US';
  if (pindah) { ss.setSpreadsheetLocale('en_US'); SpreadsheetApp.flush(); }
  try {
    return fn();
  } finally {
    if (pindah) { SpreadsheetApp.flush(); ss.setSpreadsheetLocale(asal); }
  }
}

function pastikanTab(ss, d, paksa) {
  const bulan = daftarBulan(d);
  const kurang = bulan.filter(k => !ss.getSheetByName(namaTab(k)));
  if (!paksa && !kurang.length && ss.getSheetByName('Ringkasan')) return;
  denganLocaleInggris(ss, () => {
    if (!ss.getSheetByName('Ringkasan')) { sisipTab(ss, 'Ringkasan', 0); SpreadsheetApp.flush(); }
    bulan.forEach((k, i) => {
      if (ss.getSheetByName(namaTab(k))) return;
      const sebelum = i === 0 ? 'Ringkasan!$A$5' : "'" + namaTab(bulan[i - 1]) + "'!$O$" + (8 + jumlahHari(bulan[i - 1]));
      bangunBulan(ss, k, sebelum, d.toko);
      SpreadsheetApp.flush();
    });
    bangunRingkasan(ss, bulan);
    SpreadsheetApp.flush();
  });
}

// Tab baru langsung disisipkan di tempatnya (Ringkasan paling kiri, bulan
// terbaru tepat sesudahnya) — memindah tab sesudah dibuat ternyata gagal.
// Kalau penyisipan di posisi itu ditolak, tab tetap dibuat di ujung.
function sisipTab(ss, nama, posisi) {
  try {
    return ss.insertSheet(nama, Math.min(posisi, ss.getSheets().length));
  } catch (e) {
    return ss.insertSheet(nama);
  }
}

function gayaDasar(sh, kolom) {
  sh.setHiddenGridlines(true);
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).setFontFamily('Arial').setFontSize(10).setVerticalAlignment('middle');
  kolom.forEach((w, i) => sh.setColumnWidth(i + 1, w));
}

function judul(sh, teks, sub) {
  sh.getRange('A1').setValue(teks).setFontSize(16).setFontWeight('bold').setFontColor(W.tealTua);
  sh.getRange('A2').setFormula(sub).setFontSize(9).setFontStyle('italic').setFontColor(W.abuTeks);
  sh.setRowHeight(1, 32);
  sh.setRowHeight(3, 6);
  sh.setRowHeight(5, 30);
}

function kartu(sh, kol, lebar, label, rumus, latar, warna) {
  sh.getRange(4, kol, 2, lebar).setBackground(latar);
  sh.getRange(4, kol, 1, lebar).merge();
  sh.getRange(5, kol, 1, lebar).merge();
  sh.getRange(4, kol).setValue(label).setFontSize(8).setFontWeight('bold').setFontColor(W.abuTeks).setVerticalAlignment('bottom');
  sh.getRange(5, kol).setFormula(rumus).setFontSize(14).setFontWeight('bold').setFontColor(warna)
    .setNumberFormat(RP).setHorizontalAlignment('left');
}

function kepala(rg, catatan) {
  rg.setBackground(W.teal).setFontColor('#FFFFFF').setFontWeight('bold').setFontSize(9)
    .setWrap(true).setVerticalAlignment('middle');
  return rg;
}

function barisTotal(rg) {
  rg.setFontWeight('bold').setFontColor(W.tealTua).setBackground(W.tealMuda)
    .setBorder(true, null, true, null, null, null, W.tealTua, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
}

function bangunBulan(ss, k, sebelum, toko) {
  const sh = sisipTab(ss, namaTab(k), 1);
  const n = jumlahHari(k), r0 = 9, r1 = 8 + n, T = r1 + 1, kode = kodeBulan(k + '-01');
  const y = Number(k.slice(0, 4)), m = Number(k.slice(5));
  sh.setTabColor(W.teal);
  gayaDasar(sh, [92, 66, 70, 70, 70, 104, 104, 104, 96, 100, 88, 104, 104, 108, 112, 380]);

  judul(sh, 'Laporan ' + namaBulan(k), '="Warkopsaja · diperbarui otomatis dari app · terakhir "&Data!$O$1');
  kartu(sh, 1, 2, 'TOTAL PENJUALAN', '=H' + T, W.tealPucat, W.tealTua);
  kartu(sh, 4, 2, 'GAJI JAYA', '=I' + T, W.abu, W.abuTua);
  kartu(sh, 7, 2, 'PENGELUARAN', '=J' + T, W.abu, W.abuTua);
  kartu(sh, 10, 2, 'UNTUNG / RUGI', '=L' + T, W.tealMuda, W.tealTua);
  kartu(sh, 13, 2, 'KE KAS PEMILIK', '=M' + T, W.abu, W.abuTua);
  kartu(sh, 15, 2, 'KAS TOKO AKHIR BULAN', '=O' + r1, W.tealPucat, W.tealTua);
  sh.getRange('A6').setValue('Semua angka dalam Rupiah. Arahkan kursor ke judul kolom untuk penjelasannya. Hari tanpa catatan tampil pudar.')
    .setFontSize(8).setFontStyle('italic').setFontColor(W.abuTeks);

  const judulKolom = [
    ['Tanggal', ''], ['Hari', ''],
    ['Produk Terjual', 'Jumlah kopi/teh/paket/PS terjual. Rinciannya di "Produk terjual" di bawah.'],
    ['Voucher Drop', 'Voucher yang dititipkan ke toko (stok, bukan uang).'],
    ['Voucher Laku', 'Voucher yang dilaporkan laku oleh toko.'],
    ['Penjualan Produk', 'Penjualan kopi, teh, paket, PS — angka tersimpan di app (harga hari itu).'],
    ['Setoran Voucher', 'Voucher laku × setoran per voucher (harga − komisi toko).'],
    ['Total Penjualan', 'Penjualan produk + setoran voucher.'],
    ['Gaji Jaya', 'Gaji produk + gaji per voucher laku.'],
    ['Pengeluaran', 'Belanja sungguhan (susu, gelas, dll). Setoran ke pemilik TIDAK termasuk.'],
    ['Cash Masuk', 'Uang masuk yang bukan penjualan.'],
    ['Untung / Rugi', 'Total penjualan − gaji − pengeluaran + cash masuk.'],
    ['Ke Kas Pemilik', 'Uang yang pindah ke kas pemilik (setoran tf / voucher). Bukan biaya.'],
    ['Perubahan Kas Toko', 'Untung/rugi − ke kas pemilik.'],
    ['Saldo Kas Toko', 'Isi kas toko di akhir hari itu. Sama dengan angka Kas Toko di app.'],
    ['Catatan', 'Rincian pengeluaran, cash masuk, setoran, dan voucher per toko.'],
  ];
  const hk = sh.getRange(8, 1, 1, 16);
  hk.setValues([judulKolom.map(x => x[0])]);
  kepala(hk).setHorizontalAlignment('center');
  sh.getRange(8, 16).setHorizontalAlignment('left');
  sh.getRange(8, 1, 1, 16).setNotes([judulKolom.map(x => x[1])]);
  sh.setRowHeight(8, 36);

  // Baris harian: tanggal & hari tetap, sisanya rumus ke tab Data.
  const dari = (kol, r) => '=SUMIFS(Data!$' + kol + ':$' + kol + ',Data!$A:$A,$A' + r + ')';
  const nilai = [], rumus = [];
  for (let i = 0; i < n; i++) {
    const r = r0 + i;
    const tgl = k + '-' + String(i + 1).padStart(2, '0');
    nilai.push([seri(tgl), HARI[new Date(Date.UTC(y, m - 1, i + 1)).getUTCDay()]]);
    rumus.push([
      dari('C', r), dari('D', r), dari('E', r), dari('F', r), dari('G', r),
      '=F' + r + '+G' + r,
      dari('H', r), dari('I', r), dari('J', r),
      '=H' + r + '-I' + r + '-J' + r + '+K' + r,
      dari('K', r),
      '=L' + r + '-M' + r,
      (i === 0 ? '=' + sebelum : '=O' + (r - 1)) + '+N' + r,
      '=IFERROR(VLOOKUP($A' + r + ',Data!$A:$L,12,FALSE),"")',
    ]);
  }
  sh.getRange(r0, 1, n, 2).setValues(nilai);
  sh.getRange(r0, 3, n, 14).setFormulas(rumus);
  sh.getRange(r0, 1, n, 1).setNumberFormat(TGL);
  sh.getRange(r0, 3, n + 1, 3).setNumberFormat(QTY);
  sh.getRange(r0, 6, n + 1, 10).setNumberFormat(RP);
  sh.getRange(r0, 1, n, 16).setVerticalAlignment('top')
    .setBorder(null, null, true, null, null, true, W.garis, SpreadsheetApp.BorderStyle.SOLID);
  sh.getRange(r0, 16, n, 1).setWrap(true);
  sh.getRange(r0, 12, n, 1).setFontWeight('bold');
  sh.getRange(r0, 15, n, 1).setFontColor(W.tealTua);
  for (let i = 1; i < n; i += 2) sh.getRange(r0 + i, 1, 1, 16).setBackground(W.abu);
  for (let i = 0; i < n; i++) if (nilai[i][1] === 'Minggu') sh.getRange(r0 + i, 2).setFontColor(W.merah);
  // Hari tanpa catatan di app tampil pudar.
  sh.setConditionalFormatRules([SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied('=COUNTIF(INDIRECT("Data!A:A"),$A' + r0 + ')=0')
    .setFontColor(W.pudar).setRanges([sh.getRange(r0, 1, n, 16)]).build()]);

  // Baris total
  const tot = ['="TOTAL"', '=SUMPRODUCT(--(COUNTIF(Data!$A:$A,A' + r0 + ':A' + r1 + ')>0))&" hari"'];
  for (let c = 3; c <= 14; c++) {
    const L = String.fromCharCode(64 + c);
    tot.push('=SUM(' + L + r0 + ':' + L + r1 + ')');
  }
  tot.push('=O' + r1);
  sh.getRange(T, 1, 1, 15).setFormulas([tot]);
  barisTotal(sh.getRange(T, 1, 1, 16));
  sh.setRowHeight(T, 24);

  // ---- Voucher per toko: stok awal → drop → laku → stok akhir ----
  let r = T + 3;
  sh.getRange(r, 1).setValue('Voucher per toko').setFontSize(12).setFontWeight('bold').setFontColor(W.tealTua);
  r++;
  sh.getRange(r, 1, 1, 7).setValues([['Toko', '', 'Stok Awal', 'Drop', 'Laku', 'Stok Akhir', 'Setoran (Rp)']]);
  kepala(sh.getRange(r, 1, 1, 7)).setHorizontalAlignment('center');
  sh.getRange(r, 1).setHorizontalAlignment('left');
  sh.getRange(r, 3).setNote('Stok di toko pada awal bulan: semua drop − semua laku sebelum tanggal 1.');
  const a0 = r + 1;
  const rt = (kol, nama, syarat) => 'SUMIFS(Rincian!$' + kol + ':$' + kol + ',Rincian!$C:$C,"Toko",Rincian!$D:$D,' + nama + ',' + syarat + ')';
  const baris = toko.map((nama, i) => {
    const x = a0 + i, nm = '$A' + x;
    const sblm = 'Rincian!$A:$A,"<"&$A$' + r0, bln = 'Rincian!$B:$B,' + kode;
    return [
      '=' + rt('F', nm, sblm) + '-' + rt('G', nm, sblm),
      '=' + rt('F', nm, bln), '=' + rt('G', nm, bln),
      '=C' + x + '+D' + x + '-E' + x,
      '=' + rt('E', nm, bln)];
  });
  sh.getRange(a0, 1, toko.length, 1).setValues(toko.map(t => [t]));
  sh.getRange(a0, 3, baris.length, 5).setFormulas(baris);
  sh.getRange(a0, 3, baris.length + 1, 4).setNumberFormat('#,##0;[Red]-#,##0;0');
  sh.getRange(a0, 7, baris.length + 1, 1).setNumberFormat(RP);
  sh.getRange(a0, 6, baris.length, 1).setFontWeight('bold');
  sh.getRange(a0, 1, baris.length, 7).setBorder(null, null, true, null, null, true, W.garis, SpreadsheetApp.BorderStyle.SOLID);
  const at = a0 + baris.length;
  sh.getRange(at, 1).setValue('Total');
  sh.getRange(at, 3, 1, 6).setFormulas([['=SUM(C' + a0 + ':C' + (at - 1) + ')', '=SUM(D' + a0 + ':D' + (at - 1) + ')',
    '=SUM(E' + a0 + ':E' + (at - 1) + ')', '=SUM(F' + a0 + ':F' + (at - 1) + ')', '=SUM(G' + a0 + ':G' + (at - 1) + ')',
    '=IF(G' + at + '=G' + T + ',"✓ cocok","cek!")']]);
  barisTotal(sh.getRange(at, 1, 1, 7));
  sh.getRange(at, 8).setFontWeight('bold').setFontColor(W.tealTua);

  // ---- Rincian yang panjangnya berubah-ubah: tiga daftar berdampingan ----
  r = at + 3;
  const q = (pilih, syarat, urut) => 'QUERY(Rincian!$A:$G,"select ' + pilih + ' where B = ' + kode + " and C = '" + syarat + "'" + urut + '",1)';
  const kol = (qq, i, kosong) => '=IFERROR(INDEX(' + qq + ',0,' + i + '),"' + kosong + '")';
  const qKeluar = q('D, sum(E)', 'Pengeluaran', " group by D order by sum(E) desc label D '', sum(E) ''");
  const qSetor = q('A, D, E', 'Ke pemilik', " order by A label A '', D '', E ''");
  const qProduk = q('D, sum(E)', 'Produk', " group by D order by sum(E) desc label D '', sum(E) ''");
  [[1, 'Pengeluaran per keterangan'], [6, 'Setoran ke kas pemilik'], [12, 'Produk terjual']].forEach(([c, t]) =>
    sh.getRange(r, c).setValue(t).setFontSize(12).setFontWeight('bold').setFontColor(W.tealTua));
  r++;
  sh.getRange(r, 1, 1, 4).setValues([['Keterangan', '', '', 'Jumlah (Rp)']]);
  sh.getRange(r, 6, 1, 5).setValues([['Tanggal', 'Keterangan', '', '', 'Jumlah (Rp)']]);
  sh.getRange(r, 12, 1, 3).setValues([['Produk', '', 'Jumlah']]);
  [[1, 4], [6, 5], [12, 3]].forEach(([c, w]) => kepala(sh.getRange(r, c, 1, w)).setHorizontalAlignment('left'));
  r++;
  sh.getRange(r, 1).setFormula(kol(qKeluar, 1, 'Belum ada pengeluaran'));
  sh.getRange(r, 4).setFormula(kol(qKeluar, 2, ''));
  sh.getRange(r, 6).setFormula(kol(qSetor, 1, 'Belum ada setoran'));
  sh.getRange(r, 7).setFormula(kol(qSetor, 2, ''));
  sh.getRange(r, 10).setFormula(kol(qSetor, 3, ''));
  sh.getRange(r, 12).setFormula(kol(qProduk, 1, 'Belum ada penjualan produk'));
  sh.getRange(r, 14).setFormula(kol(qProduk, 2, ''));
  sh.getRange(r, 4, 80, 1).setNumberFormat(RP);
  sh.getRange(r, 6, 80, 1).setNumberFormat(TGL).setHorizontalAlignment('left');
  sh.getRange(r, 10, 80, 1).setNumberFormat(RP);
  sh.getRange(r, 14, 80, 1).setNumberFormat(QTY);
  [1, 7, 12].forEach(c => sh.getRange(r, c, 80, 1).setWrap(false));

  sh.setFrozenRows(8);
  sh.setFrozenColumns(2);
  return sh;
}

// ================= Ringkasan =================

function bangunRingkasan(ss, bulan) {
  const sh = ss.getSheetByName('Ringkasan');
  sh.getCharts().forEach(c => sh.removeChart(c));
  sh.getRange(1, 1, sh.getMaxRows(), sh.getMaxColumns()).breakApart();
  sh.clear();
  sh.clearNotes();
  sh.setConditionalFormatRules([]);
  sh.setTabColor(W.tealTua);
  gayaDasar(sh, [140, 72, 104, 104, 72, 108, 104, 104, 90, 112, 104, 108, 116]);

  const awal = bulan[0];
  const S = 'DATE(' + awal.slice(0, 4) + ',' + Number(awal.slice(5)) + ',1)';
  const kemarin = new Date(Date.UTC(Number(awal.slice(0, 4)), Number(awal.slice(5)) - 1, 0));
  const labelBuka = 'KAS TOKO ' + kemarin.getUTCDate() + ' ' + BLN[kemarin.getUTCMonth()].toUpperCase() + ' ' + kemarin.getUTCFullYear();
  const sebelum = kol => 'SUMIFS(Data!$' + kol + ':$' + kol + ',Data!$A:$A,"<"&' + S + ')';

  const H = 8, r0 = 9, r1 = 8 + bulan.length, T = r1 + 1;
  judul(sh, 'Laporan Bulanan Warkopsaja',
    '="Hasil transaksi app kas warkop mulai ' + namaBulan(awal) + ' · diperbarui otomatis · terakhir "&Data!$O$1');
  kartu(sh, 1, 2, labelBuka, '=Data!$O$2+' + sebelum('F') + '+' + sebelum('G') + '-' + sebelum('H') + '-' +
    sebelum('I') + '+' + sebelum('J') + '-' + sebelum('K'), W.abu, W.abuTua);
  sh.getRange('A5').setNote('Saldo pembuka laporan: Saldo Awal di app ditambah semua catatan sebelum ' +
    namaBulan(awal) + ' (catatan lama itu sendiri tidak ditampilkan).');
  kartu(sh, 4, 2, 'TOTAL PENJUALAN', '=F' + T, W.tealPucat, W.tealTua);
  kartu(sh, 7, 2, 'TOTAL UNTUNG / RUGI', '=J' + T, W.tealMuda, W.tealTua);
  kartu(sh, 10, 2, 'KE KAS PEMILIK', '=K' + T, W.abu, W.abuTua);
  kartu(sh, 12, 2, 'KAS TOKO SEKARANG', '=M' + r1, W.tealPucat, W.tealTua);
  sh.getRange('L5').setNote('Harus sama dengan angka Kas Toko di app.');
  sh.getRange('A6').setValue('Klik nama bulan untuk membuka rincian hariannya. Sheet ini terisi sendiri dari app setiap 5 menit ' +
    'dan setiap kali dibuka; untuk seketika: menu Warkopsaja → Perbarui sekarang.')
    .setFontSize(8).setFontStyle('italic').setFontColor(W.abuTeks);

  const hk = sh.getRange(H, 1, 1, 13);
  hk.setValues([['Bulan', 'Hari Tercatat', 'Penjualan Produk', 'Setoran Voucher', 'Voucher Laku', 'Total Penjualan',
    'Gaji Jaya', 'Pengeluaran', 'Cash Masuk', 'Untung / Rugi', 'Ke Kas Pemilik', 'Perubahan Kas Toko', 'Kas Toko Akhir Bulan']]);
  kepala(hk).setHorizontalAlignment('center');
  sh.getRange(H, 1).setHorizontalAlignment('left');
  sh.setRowHeight(H, 36);

  const rumus = bulan.map((k, i) => {
    const r = r0 + i, kode = kodeBulan(k + '-01'), tab = ss.getSheetByName(namaTab(k));
    const b = kol => '=SUMIFS(Data!$' + kol + ':$' + kol + ',Data!$B:$B,' + kode + ')';
    return ['=HYPERLINK("#gid=' + tab.getSheetId() + '","' + namaBulan(k) + '")',
      '=COUNTIF(Data!$B:$B,' + kode + ')', b('F'), b('G'), b('E'), '=C' + r + '+D' + r, b('H'), b('I'), b('J'),
      '=F' + r + '-G' + r + '-H' + r + '+I' + r, b('K'), '=J' + r + '-K' + r,
      "='" + namaTab(k) + "'!$O$" + (8 + jumlahHari(k))];
  });
  sh.getRange(r0, 1, bulan.length, 13).setFormulas(rumus);
  sh.getRange(r0, 1, bulan.length, 1).setFontColor(W.teal).setFontLine('underline');
  sh.getRange(r0, 2, bulan.length + 1, 1).setNumberFormat(QTY);
  sh.getRange(r0, 3, bulan.length + 1, 11).setNumberFormat(RP);
  sh.getRange(r0, 5, bulan.length + 1, 1).setNumberFormat(QTY);
  sh.getRange(r0, 10, bulan.length, 1).setFontWeight('bold');
  sh.getRange(r0, 1, bulan.length, 13).setBorder(null, null, true, null, null, true, W.garis, SpreadsheetApp.BorderStyle.SOLID);
  for (let i = 1; i < bulan.length; i += 2) sh.getRange(r0 + i, 1, 1, 13).setBackground(W.abu);

  const tot = ['="TOTAL"'];
  for (let c = 2; c <= 12; c++) {
    const L = String.fromCharCode(64 + c);
    tot.push('=SUM(' + L + r0 + ':' + L + r1 + ')');
  }
  tot.push('=M' + r1);
  sh.getRange(T, 1, 1, 13).setFormulas([tot]);
  barisTotal(sh.getRange(T, 1, 1, 13));
  sh.setRowHeight(T, 24);

  // Grafik
  const rg = T + 2;
  sh.insertChart(sh.newChart().setChartType(Charts.ChartType.COLUMN)
    .addRange(sh.getRange(H, 1, bulan.length + 1, 1)).addRange(sh.getRange(H, 10, bulan.length + 1, 1))
    .setNumHeaders(1).setPosition(rg, 1, 0, 0)
    .setOption('title', 'Untung / rugi per bulan (Rp)').setOption('legend', { position: 'none' })
    .setOption('colors', [W.teal]).setOption('width', 560).setOption('height', 280).build());
  sh.insertChart(sh.newChart().setChartType(Charts.ChartType.LINE)
    .addRange(sh.getRange(H, 1, bulan.length + 1, 1)).addRange(sh.getRange(H, 13, bulan.length + 1, 1))
    .setNumHeaders(1).setPosition(rg, 7, 0, 0)
    .setOption('title', 'Kas toko akhir bulan (Rp)').setOption('legend', { position: 'none' })
    .setOption('colors', [W.tealTua]).setOption('pointSize', 6).setOption('width', 560).setOption('height', 280).build());

  const rp = rg + 16;
  sh.getRange(rp, 1).setValue('Cara membaca').setFontSize(12).setFontWeight('bold').setFontColor(W.tealTua);
  const istilah = [
    ['Total Penjualan', 'Penjualan kopi & produk ditambah setoran voucher toko (laku × setoran per voucher, sesudah komisi toko).'],
    ['Gaji Jaya', 'Gaji per produk terjual + gaji per voucher laku. Dibayar harian.'],
    ['Pengeluaran', 'Belanja sungguhan: susu, gelas, air, dll. Setoran ke pemilik tidak dihitung di sini.'],
    ['Untung / Rugi', 'Total penjualan − gaji − pengeluaran + cash masuk. Inilah hasil usaha.'],
    ['Ke Kas Pemilik', 'Uang yang dipindah ke kas pemilik (setoran "tf …" dan voucher yang disetor langsung). Bukan biaya, bukan rugi.'],
    ['Kas Toko', 'Isi laci toko: saldo pembuka + semua (untung/rugi − ke kas pemilik). Sama dengan angka Kas Toko di app.'],
    ['Bulan baru', 'Tab bulan baru dibuat sendiri begitu bulannya mulai. Jangan ubah angka di sheet — ubah di app.'],
  ];
  sh.getRange(rp + 1, 1, istilah.length, 1).setValues(istilah.map(x => [x[0]])).setFontWeight('bold').setFontSize(9);
  sh.getRange(rp + 1, 3, istilah.length, 1).setValues(istilah.map(x => [x[1]])).setFontSize(9).setFontColor(W.abuTua);

  sh.setFrozenRows(8);
  sh.setFrozenColumns(1);
}

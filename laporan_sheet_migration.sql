-- Laporan Google Sheet: satu pintu BACA-SAJA untuk skrip di Google Sheet
-- "Laporan Bulanan Warkopsaja" (scripts/laporan-sheet.gs).
--
-- Sheet tidak login sebagai pengguna app. Ia memanggil fungsi laporan_sheet()
-- dengan anon key + kunci rahasia. Fungsi ini hanya MEMBACA entries,
-- voucher_toko, dan config (saldo_awal, katalog); tidak ada jalur tulis.
-- Kunci disimpan sebagai hash di tabel kunci_laporan, yang tidak bisa dibaca
-- lewat API (RLS aktif tanpa policy).
--
-- Kunci TIDAK ditulis di berkas ini (repo publik). Sesudah migrasi, daftarkan
-- kunci di SQL Editor:
--   insert into public.kunci_laporan (hash, catatan)
--   values (encode(sha256(convert_to('<KUNCI>', 'UTF8')), 'hex'), 'Google Sheet');
-- Mencabut kunci: delete from public.kunci_laporan where catatan = 'Google Sheet';

create table if not exists public.kunci_laporan (
  hash    text primary key,
  catatan text,
  dibuat  timestamptz not null default now()
);
alter table public.kunci_laporan enable row level security;
revoke all on public.kunci_laporan from anon, authenticated;

create or replace function public.laporan_sheet(kunci text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if kunci is null or length(kunci) < 32 or not exists (
    select 1 from public.kunci_laporan
    where hash = encode(sha256(convert_to(kunci, 'UTF8')), 'hex')
  ) then
    raise exception 'kunci laporan tidak sah' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'dibuat', now(),
    'entries', coalesce((
      select jsonb_agg(jsonb_build_object(
        'date', e.date, 'quantities', e.quantities, 'expenses', e.expenses,
        'total_penjualan', e.total_penjualan, 'gaji', e.gaji,
        'total_pengeluaran', e.total_pengeluaran) order by e.date)
      from public.entries e), '[]'::jsonb),
    'voucher_toko', coalesce((
      select jsonb_agg(jsonb_build_object(
        'date', v.date, 'toko_id', v.toko_id, 'drop_qty', v.drop_qty,
        'laku_qty', v.laku_qty, 'ke_pemilik', v.ke_pemilik) order by v.date, v.toko_id)
      from public.voucher_toko v), '[]'::jsonb),
    'config', coalesce((
      select jsonb_object_agg(c.key, c.value)
      from public.config c where c.key in ('saldo_awal', 'katalog')), '{}'::jsonb)
  );
end;
$$;

revoke all on function public.laporan_sheet(text) from public;
grant execute on function public.laporan_sheet(text) to anon, authenticated;

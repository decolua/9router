# Smart Account Routing · 9Router

Di **Dashboard → Endpoint → API Keys**, aktifkan **Require API Key** bila semua klien lokal juga harus memakai key. Koneksi baru mengikuti routing standar dan belum dapat dipinjam. Untuk isolasi, pilih **Private**. Kebijakan provider selalu berlaku bersama izin model/combo, masa berlaku, dan limit key.

**Smart Fallback** untuk chat tersedia pada provider dengan koneksi akun. Codex dan Kiro mendukung peringkat kuota, pemeriksaan kuota, dan reserve. Kiro menggunakan reset yang dilaporkan provider, bukan jendela 5 jam/mingguan Codex. Jika kuota tidak dapat diverifikasi, akun Codex atau Kiro tersebut tidak dapat dipinjam.

Provider lain menggunakan urutan manual: urutan akun yang dipilih atau prioritas koneksi provider. Peminjaman hanya dimulai jika setiap akun utama mengembalikan kode kuota yang dikenali, misalnya `insufficient_quota`; 429 sementara, pesan ambigu, atau gangguan layanan tidak cukup. Tidak ada reserve atau peringkat kuota untuk akun manual. Di **Account Pool**, aktifkan sharing untuk akun cadangan; akun manual yang ditetapkan untuk sharing hanya dapat dipinjam lewat aturan Smart Fallback yang eksplisit.

Buka dropdown untuk mencari provider berdasarkan nama atau ID, akun berdasarkan nama atau email, dan API key berdasarkan nama. Gunakan tombol panah untuk menavigasi hasil, Enter untuk memilih, dan Escape untuk menutup.

## Contoh lima akun

1. Hubungkan A, B, C, D, E melalui Providers → Codex. Di **Account Pool · Codex** pilih *All authorized keys* atau *Selected keys only* untuk akun yang boleh dipinjam, lalu **Save account** untuk masing-masing akun. Gunakan **Check quota** untuk melihat jendela, waktu pemeriksaan, dan reset. Reserve global 20% dapat ditimpa per akun. Reserve adalah ambang seleksi berdasarkan data terakhir; request paralel bisa mengurangi sisa aktual lebih jauh.
2. Buat atau edit key. Di **Routing & Assignment**, pilih *Only selected providers*, tambahkan `codex`, lalu *Smart fallback*. Tetapkan Bryan → A, Adit → B, Aby → C, Kobas → D lalu E. Atur urutan dengan *Move up*. *Provider restricted* memakai pemilihan standar; *Strict assignment* hanya menggunakan daftar utama. *Default / Inherit* tidak menambah batasan provider.
3. Pilih semua akun bersama, akun pilihan, atau akun tanpa assignment. Izin akun tetap diperiksa. *Nearest reset* memakai reset valid terdekat pada jendela pembatas (atau 5 jam/mingguan). *Most quota* mengurutkan sisa terendah semua jendela yang berlaku dikurangi reserve. Sisa B–E 80/90/50/50% dan reset 72/48/36/18 jam memilih E atau C sesuai strategi bila A habis. Setelah pulih, A diprioritaskan lagi.
4. Simpan. Gunakan endpoint dan API key yang sama seperti sebelumnya. Lihat log `ROUTING` untuk ID key, akun, jalur, dan alasan. Atribusi chat disimpan di `usageHistory.meta.routing` bersama baris penggunaan. Tidak ada retry setelah respons sukses diteruskan ke klien.

Pengaturan awal: TTL kuota 60 detik (1–3600), maksimal empat akun cadangan berbeda per request. Hanya kuota habis terkonfirmasi yang mengizinkan peminjaman. Kegagalan jaringan, OAuth, dan 429 sementara saja tidak cukup. Jika tidak ada cadangan layak, kuota habis menghasilkan 429 dengan `Retry-After` bila diketahui. Kuota tidak diketahui tidak dapat dipinjam. Akun utama tanpa data awal masih bisa dicoba langsung.

## API admin

`GET /api/keys/routing` menyediakan ID koneksi dan pengaturan bawaan. Contoh field untuk `POST /api/keys` (sertakan `name`) atau `PUT /api/keys/:id`:

```json
{"routing":{"mode":"restricted","providers":[
  {"provider":"codex","mode":"smart","primary":["id-D","id-E"],"pool":"selected","accounts":["id-B","id-C"],"strategy":"reset","resetWindow":"limiting"}
]}}
```

`PUT /api/providers/:id` menerima `{"sharing":{"mode":"selected","keyIds":["id-bryan"],"reserve":20}}`. Mode lain: `legacy`, `private`, `shared`. `PATCH /api/settings` menerima `{"accountRouting":{"strategy":"reset","resetWindow":"limiting","reserve":20,"ttlSeconds":60}}`.

## Upgrade dan rollback

Hentikan server, cadangkan seluruh `DATA_DIR` termasuk SQLite, dan simpan versi aplikasi sebelumnya. Jalankan `npm install`, `npm run build`, lalu `npm start`. Migrasi skema 4 menambah `apiKeys.routing`; nilai SQL NULL berarti Inherit. Verifikasi key lama dan key terbatas sebelum membuka akses. Jika assignment dihapus, pilih ulang koneksi melalui editor. Policy rusak memblokir akses.

Untuk rollback, hentikan server, pulihkan versi aplikasi dan salinan `DATA_DIR` sebelum upgrade lalu build ulang. Versi lama tidak menegakkan routing baru: nonaktifkan key yang memerlukan isolasi sebelum mengaktifkan kembali trafik. Restore dari cadangan mengembalikan penggunaan dan konfigurasi ke saat backup.

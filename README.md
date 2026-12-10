# Tab Stay Active 1.2.0

Ekstensi Chromium Manifest V3 untuk mencegah pembuangan otomatis tab pilihan melalui `chrome.tabs.update({autoDiscardable:false})`.

## Instalasi
Ekstrak ZIP, buka chrome://extensions, aktifkan Developer mode, pilih Load unpacked dan pilih direktori yang berisi manifest.json.

## Penggunaan
Aktifkan perlindungan pada tab pilihan melalui popup. Matikan untuk mengembalikan nilai autoDiscardable sebelumnya. Perbaiki sekarang memeriksa dan menerapkan ulang perlindungan. Status disimpan selama sesi browser, bukan lintas restart.

## Batasan dan perubahan
Tidak memalsukan fokus atau visibility, tidak mengubah timer, tidak menggunakan debugger atau injeksi halaman. Browser masih dapat membatasi timer, membekukan tab, atau menghentikan proses karena tekanan memori. Tidak menjamin koneksi jaringan tetap hidup. Versi ini sengaja menghapus mekanisme spoofing lama dan izin akses seluruh situs. Saat migrasi, muat ulang tab yang sebelumnya dimodifikasi oleh versi lama. Jika nilai discard lama masih tertinggal, periksa chrome://discards.

Lisensi MIT; lihat LICENSE. Branding dan ikon asli dipertahankan.

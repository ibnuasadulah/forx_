// FOR-X: perbaikan teks klaim sebelum launching.
// Jalankan dari folder utama proyek (yang berisi folder public/):  node apply-fixes.js
// Skrip hanya mengganti teks yang cocok persis. Bagian yang tidak ditemukan dilewati
// (misalnya karena sudah kamu ubah sendiri), jadi perubahanmu yang lain tidak tertimpa.
const fs = require('fs');
const path = require('path');

const IBP_LAMA = 'Pelatihan komprehensif bagi Anda yang ingin menjadi Introducer Broker (IB) profesional. Dapatkan bimbingan membangun jaringan klien, skema rebate tertinggi, dan passive income jangka panjang.';
const IBP_BARU = 'Bergabunglah bersama FOR-X Partnership dan kembangkan peluang bisnis Anda dengan dukungan penuh dari tim kami.';
const IBM3_LAMA = 'Teknik menjaga kepuasan klien agar terus aktif bertransaksi dengan manajemen risiko yang benar.';
const IBM3_BARU = 'Teknik menjaga hubungan jangka panjang dengan partner, serta meningkatkan loyalitas dan performa kemitraan.';
const IBM4_LAMA = 'Memanfaatkan fitur Copy Trade Circle agar klien awam tetap bisa mendulang hasil konsisten tanpa beban analisa.';
const IBM4_BARU = 'Memanfaatkan fitur dan tools FOR-X untuk mengoptimalkan pertumbuhan jaringan partner secara maksimal.';
const SUB_ID_LAMA = 'Ribuan trader telah merasakan kemudahan navigasi pasar bersama kami.';
const SUB_ID_BARU = 'Cerita anggota komunitas FOR-X tentang pengalaman belajar mereka.';
const SUB_EN_LAMA = 'Thousands of traders have found navigating the markets easier with us.';
const ABP_LAMA = 'dan konsisten mendulang profit di pasar Forex';
const ABP_BARU = 'dan disiplin mengelola risiko di pasar Forex';
const SUB_EN_BARU = 'Stories from FOR-X community members about their learning experience.';


// ---- Tiga kartu fitur (bukan testimoni) agar bagian Testimoni tetap 6 kartu ----
const TF_ID = "tf1t:'Materi Belajar Bertahap',tf1d:'Dari dasar analisa sampai manajemen risiko, tersusun bertahap lewat Academy, glosarium, dan artikel.',"
  + "tf2t:'Komunitas yang Saling Mendukung',tf2d:'Berdiskusi dan bertukar sudut pandang dengan sesama trader di forum komunitas FOR-X.',"
  + "tf3t:'Terminal Demo Tanpa Modal',tf3d:'Latihan entry, Take Profit, dan Stop Loss dengan saldo simulasi, tanpa memakai uang sungguhan.',tfCap:'Fitur FOR-X'";
const TF_EN = "tf1t:'Step-by-Step Learning',tf1d:'From analysis basics to risk management, organized step by step across the Academy, glossary, and articles.',"
  + "tf2t:'A Supportive Community',tf2d:'Discuss and exchange perspectives with fellow traders in the FOR-X community forum.',"
  + "tf3t:'Demo Terminal, No Real Money',tf3d:'Practice entries, Take Profit, and Stop Loss with a simulated balance, without using real money.',tfCap:'FOR-X Feature'";
const TF_RENDER = "\n$('#testi').insertAdjacentHTML('beforeend',[['tf1','<path d=\"M4 5.5A1.5 1.5 0 0 1 5.5 4H20v14H5.5A1.5 1.5 0 0 0 4 19.5v-14zM4 19.5A1.5 1.5 0 0 0 5.5 21H20\"/>'],['tf2','<circle cx=\"9\" cy=\"8\" r=\"3.2\"/><path d=\"M3 20c.5-3.4 3-5.2 6-5.2s5.5 1.8 6 5.2M16 5.2a3.2 3.2 0 0 1 0 5.6M18 15c1.9.7 3.1 2.3 3.4 5\"/>'],['tf3','<path d=\"M4 19V5M4 19h16M8 15l3-4 3 2 5-6\"/>']].map(f=>'<figure class=\"tcard tfeat\"><i class=\"tfi\"><svg viewBox=\"0 0 24 24\" aria-hidden=\"true\">'+f[1]+'</svg></i><h3 data-i=\"'+f[0]+'t\">'+T[lang][f[0]+'t']+'</h3><p data-i=\"'+f[0]+'d\">'+T[lang][f[0]+'d']+'</p><figcaption><span><small data-i=\"tfCap\">'+T[lang].tfCap+'</small></span></figcaption></figure>').join(''));\n$('#faq').innerHTML=D.faq.map";
const TF_CSS = `
/* Kartu fitur di bagian Testimoni (bukan testimoni member) */
.tfeat .tfi{display:grid;place-items:center;width:40px;height:40px;margin-bottom:16px;border-radius:12px;background:color-mix(in srgb,var(--brand) 14%,var(--surface))}
.tfeat .tfi svg{width:20px;height:20px;fill:none;stroke:var(--brand);stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
.tfeat h3{margin:0 0 10px;font-size:16px;line-height:1.35}
.tfeat p{margin:0 0 22px;font-size:14.5px;line-height:1.7;color:var(--muted)}
`;

const tugas = [
  ['public/ib.html', IBP_LAMA, IBP_BARU],
  ['public/partnership.html', IBP_LAMA, IBP_BARU],
  ['public/ib.html', IBM3_LAMA, IBM3_BARU],
  ['public/partnership.html', IBM3_LAMA, IBM3_BARU],
  ['public/ib.html', IBM4_LAMA, IBM4_BARU],
  ['public/partnership.html', IBM4_LAMA, IBM4_BARU],
  ['public/index.html', SUB_ID_LAMA, SUB_ID_BARU],
  ['public/js/app.js', SUB_ID_LAMA, SUB_ID_BARU],
  ['public/js/app.js', SUB_EN_LAMA, SUB_EN_BARU],
  ['public/index.html', ABP_LAMA, ABP_BARU],
  ['public/js/app.js', ABP_LAMA, ABP_BARU],
  // kartu fitur (dilewati bila sudah dipasang)
  ['public/js/app.js', "tsRole:'Member For-X'", "tsRole:'Member For-X'," + TF_ID, "tf1t:"],
  ['public/js/app.js', "tsRole:'FOR-X Member'", "tsRole:'FOR-X Member'," + TF_EN, "tf1t:'Step-by-Step"],
  ['public/js/app.js', "\n$('#faq').innerHTML=D.faq.map", TF_RENDER, "tfeat"],
  // hapus testimoni yang berisi klaim hasil/penghasilan
  ['public/js/app.js', /\['(?:King|Dewi|Farhan)','.*?'\],?/g, ''],
];

let diterapkan = 0, dilewati = 0;
const cache = {};
for (const [f, cari, ganti, kecuali] of tugas) {
  const p = path.join(process.cwd(), f);
  if (!fs.existsSync(p)) { console.log('DILEWATI  ' + f + '  (file tidak ada)'); dilewati++; continue; }
  if (cache[p] === undefined) cache[p] = fs.readFileSync(p, 'utf8');
  const s = cache[p];
  if (kecuali && s.includes(kecuali)) { console.log('SUDAH ADA ' + f + '  (' + kecuali.slice(0, 18) + '...)'); dilewati++; continue; }
  const ada = typeof cari === 'string' ? s.includes(cari) : (cari.lastIndex = 0, cari.test(s));
  if (!ada) { console.log('DILEWATI  ' + f + '  (teks tidak ditemukan, mungkin sudah kamu ubah)'); dilewati++; continue; }
  if (typeof cari !== 'string') cari.lastIndex = 0;
  cache[p] = typeof cari === 'string' ? s.split(cari).join(ganti) : s.replace(cari, ganti);
  console.log('DITERAPKAN ' + f);
  diterapkan++;
}

// tambah CSS kartu fitur
{
  const pc = path.join(process.cwd(), 'public/css/style.css');
  if (fs.existsSync(pc)) {
    const c = fs.readFileSync(pc, 'utf8');
    if (c.includes('.tfeat')) { console.log('SUDAH ADA public/css/style.css  (.tfeat)'); dilewati++; }
    else { fs.writeFileSync(pc, c.replace(/\s*$/, '\n') + TF_CSS); console.log('DITERAPKAN public/css/style.css'); diterapkan++; }
  } else { console.log('DILEWATI  public/css/style.css  (file tidak ada)'); dilewati++; }
}
for (const [p, s] of Object.entries(cache)) fs.writeFileSync(p, s);
console.log(`\nSelesai: ${diterapkan} perubahan diterapkan, ${dilewati} dilewati.`);

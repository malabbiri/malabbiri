import { SubmissionRecord, ApplicationStatus } from '../types';
import { APP_INFO } from '../data/services';
import { formatIndoDate } from './date';

export function isValidWhatsAppPhone(phone?: string): boolean {
  if (!phone) return false;
  const trimmed = phone.trim();
  if (!trimmed || trimmed === '-' || trimmed.toLowerCase() === 'tidak ada') return false;
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) return false;
  const digits = trimmed.replace(/[^0-9]/g, '');
  return digits.length >= 8 && digits.length <= 15;
}

export function normalizePhoneNumber(phone: string): string {
  let cleaned = phone.replace(/[^0-9]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('0')) {
    cleaned = '62' + cleaned.slice(1);
  } else if (!cleaned.startsWith('62')) {
    cleaned = '62' + cleaned;
  }
  return cleaned;
}

export function createWhatsAppUrl(phone: string, message: string): string {
  const normalizedPhone = normalizePhoneNumber(phone);
  if (!normalizedPhone) return '';
  const encodedText = encodeURIComponent(message);
  return `https://wa.me/${normalizedPhone}?text=${encodedText}`;
}

export function generateSubmissionWAMessage(submission: SubmissionRecord): string {
  return `*BUKTI PENDAFTARAN LAYANAN MALA'BIRI*
_Seksi Bimas Islam Kemenag Kabupaten Gowa_
------------------------------------------
Assalamu'alaikum Wr. Wb.
Yth. Bapak/Ibu *${submission.applicantName}*,

Permohonan layanan Anda telah berhasil terdaftar dalam sistem MALA'BIRI dengan rincian berikut:

📌 *No. Tiket Registrasi:* *${submission.id}*
📋 *Layanan:* ${submission.serviceTitle}
🏛 *Instansi/Lembaga:* ${submission.institutionName || submission.formData.institutionName || '-'}
📍 *Alamat:* ${submission.address}
📅 *Waktu Pengajuan:* ${formatIndoDate(submission.submittedAt)}
🔐 *Kode Verifikasi:* \`${submission.verificationCode}\`

Status berkas saat ini: *MENUNGGU VERIFIKASI*

Silakan cek malabbiri secara berkala:
https://malabbiri.vercel.app/
(Gunakan menu *Lacak Dokumen* dengan memasukkan Nomor Tiket *${submission.id}*)

Petugas Seksi Bimas Islam Kemenag Gowa akan memverifikasi berkas Anda. Terima kasih telah menggunakan layanan digital MALA'BIRI.

_Wassalamu'alaikum Wr. Wb._
*Seksi Bimas Islam Kantor Kemenag Kab. Gowa*
Jl. H. Agussalim No. 3 Sungguminasa`;
}

export function generateStatusUpdateWAMessage(
  submission: SubmissionRecord,
  newStatus: ApplicationStatus,
  officerNote?: string,
  epaiGrade?: string
): string {
  const statusLabels: Record<ApplicationStatus, string> = {
    SUBMITTED: 'Diterima di Sistem (Menunggu Verifikasi)',
    VERIFYING: 'Sedang Diverifikasi Petugas',
    REVIEW: 'Proses Telaah / Pengukuran',
    APPROVED: 'DISETUJUI',
    COMPLETED: 'DISETUJUI & DOKUMEN RESMI DITERBITKAN',
    REVISION_NEEDED: 'PERLU PERBAIKAN / REVISI BERKAS',
    REJECTED: 'DITOLAK'
  };

  const activeGrade = epaiGrade || submission.epaiGrade;
  let gradeSection = '';
  if (activeGrade) {
    gradeSection = `\n🎖️ *Hasil Penilaian Laporan e-PAI:* *${activeGrade}*\n`;
  }

  let noteSection = '';
  if (officerNote && officerNote.trim() && officerNote.trim() !== '-') {
    noteSection = `\n📝 *Catatan Petugas:* \n"${officerNote.trim()}"\n`;
  }

  let actionAdvice = '';
  if (newStatus === 'APPROVED') {
    actionAdvice = `\n✅ *Permohonan Disetujui!* Berkas Anda telah ditelaah dan dinyatakan *Disetujui* oleh Seksi Bimas Islam Kemenag Kab. Gowa. Tahapan selanjutnya adalah finalisasi dan penerbitan dokumen resmi.`;
  } else if (newStatus === 'COMPLETED') {
    actionAdvice = `\n🎉 *Alhamdulillah!* Dokumen/Rekomendasi resmi Anda telah diterbitkan. Anda dapat mengunduh bukti digital melalui MALA'BIRI (https://malabbiri.vercel.app/) atau mengambil berkas fisik di Kantor Kemenag Kab. Gowa (Senin-Kamis 07.30-16.00 WITA, Jumat 07.30-16.30 WITA).`;
  } else if (newStatus === 'REVISION_NEEDED') {
    actionAdvice = `\n⚠️ *Perhatian:* Terdapat berkas yang perlu perbaikan/dilengkapi sesuai catatan verifikator di atas.\n\n💡 *PENTING:* Anda *TIDAK PERLU* mendaftar permohonan baru! Nomor tiket Anda (*${submission.id}*) tetap berlaku. Silakan buka menu *Lacak Permohonan* pada MALA'BIRI (https://malabbiri.vercel.app/), masukkan nomor tiket Anda, lalu unggah ulang berkas perbaikan langsung di formulir pelacakan untuk diverifikasi kembali oleh petugas.`;
  } else if (newStatus === 'REVIEW') {
    actionAdvice = `\nBerkas Anda telah lolos verifikasi awal dan saat ini dalam tahap telaah pimpinan atau pengukuran lapangan.`;
  }

  return `*UPDATE STATUS BERKAS MALA'BIRI*
_Seksi Bimas Islam Kemenag Kab. Gowa_
------------------------------------------
Assalamu'alaikum Wr. Wb.
Yth. *${submission.applicantName}*,

Pemberitahuan perubahan status permohonan layanan:

📌 *No. Tiket:* *${submission.id}*
📋 *Layanan:* ${submission.serviceTitle}
📊 *Status Terkini:* *${statusLabels[newStatus]}*${gradeSection}${noteSection}${actionAdvice}

Silakan cek malabbiri secara berkala:
https://malabbiri.vercel.app/

Kontak Seksi Bimas Islam Kemenag Gowa:
WA: ${APP_INFO.phone}
Email: ${APP_INFO.email}

Terima kasih atas kerja samanya.
_Wassalamu'alaikum Wr. Wb._`;
}

export function openWhatsAppChat(phone: string, message: string): boolean {
  if (!isValidWhatsAppPhone(phone)) return false;
  const url = createWhatsAppUrl(phone, message);
  if (!url) return false;
  window.open(url, '_blank', 'noopener,noreferrer');
  return true;
}

export function openHotlineWhatsApp(inquiryContext?: string): void {
  const text = inquiryContext
    ? `Halo Petugas Seksi Bimas Islam Kemenag Gowa, saya ingin berkonsultasi mengenai layanan MALA'BIRI: ${inquiryContext}`
    : `Assalamu'alaikum, Halo Petugas Seksi Bimas Islam Kemenag Gowa, saya ingin bertanya seputar layanan MALA'BIRI...`;
  openWhatsAppChat(APP_INFO.phone, text);
}

export function generateRevisionConfirmationWAMessage(
  submission: SubmissionRecord,
  applicantNote?: string
): string {
  return `*KONFIRMASI PERBAIKAN BERKAS MALA'BIRI*
_Seksi Bimas Islam Kemenag Kabupaten Gowa_
------------------------------------------
Assalamu'alaikum Wr. Wb.
Kepada Yth. Petugas Verifikator Seksi Bimas Islam Kemenag Kab. Gowa,

Saya pemohon layanan:
📌 *No. Tiket Registrasi:* *${submission.id}*
👤 *Nama Pemohon:* ${submission.applicantName}
📋 *Layanan:* ${submission.serviceTitle}
🏛 *Instansi/Lembaga:* ${submission.institutionName || '-'}
📱 *No. HP/WA:* ${submission.phone}

Menginformasikan bahwa saya telah selesai *mengunggah ulang berkas perbaikan* sesuai catatan verifikator melalui sistem MALA'BIRI.${applicantNote?.trim() ? `\n\n📝 *Catatan Perbaikan dari Pemohon:* \n"${applicantNote.trim()}"` : ''}

Mohon kiranya berkas kami dapat diverifikasi kembali. Terima kasih banyak atas bimbingan dan pelayanannya.

_Wassalamu'alaikum Wr. Wb._`;
}


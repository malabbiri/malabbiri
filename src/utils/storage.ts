import { 
  collection, 
  doc, 
  setDoc, 
  getDocs, 
  getDocsFromServer,
  onSnapshot, 
  query, 
  orderBy, 
  deleteDoc,
  writeBatch
} from 'firebase/firestore';
import { db, OperationType, handleFirestoreError } from '../lib/firebase';
import { SubmissionRecord, SurveyRecord, ApplicationStatus, UploadedFileInfo } from '../types';
import { INITIAL_SUBMISSIONS, INITIAL_SURVEYS } from '../data/initialData';
import { generateFileKey, storeFileInDb } from './indexedDbStorage';
import { resolveAutoKuaName, cleanAndTidyNotes } from './notesHelper';
import { parseDateSafe } from './date';
import {
  isSupabaseConfigured,
  loadSupabaseConfigFromCloud,
  onSupabaseConfigChange
} from '../lib/supabase';
import {
  upsertSubmissionToSupabase,
  upsertSubmissionsBatchToSupabase,
  fetchSubmissionsFromSupabase,
  deleteSubmissionFromSupabase,
  deleteSubmissionsBatchFromSupabase,
  upsertSurveyToSupabase,
  fetchSurveysFromSupabase,
  subscribeToSupabaseRealtime
} from './supabaseSync';

const SUBMISSIONS_KEY = 'malabbiri_submissions_v3';
const SURVEYS_KEY = 'malabbiri_surveys_v3';
const DELETED_IDS_KEY = 'malabbiri_deleted_ids_v1';

function getDeletedSubmissionIds(): Set<string> {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = localStorage.getItem(DELETED_IDS_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          return new Set(arr.map((id) => String(id).toUpperCase()));
        }
      }
    }
  } catch {
    // ignore
  }
  return new Set<string>();
}

function markSubmissionIdsDeleted(ids: string[]): void {
  if (!ids || ids.length === 0) return;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const set = getDeletedSubmissionIds();
      ids.forEach((id) => {
        if (id) set.add(id.toUpperCase());
      });
      const bounded = Array.from(set).slice(-5000);
      localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(bounded));
    }
  } catch {
    // ignore
  }
}

function unmarkSubmissionIdDeleted(id: string): void {
  if (!id) return;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const set = getDeletedSubmissionIds();
      if (set.delete(id.toUpperCase())) {
        localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(Array.from(set)));
      }
    }
  } catch {
    // ignore
  }
}

export function isTimestampOrDateString(str?: string): boolean {
  if (!str) return false;
  const s = str.trim();
  if (/\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}/.test(s)) return true;
  if (/\d{1,2}:\d{1,2}/.test(s) || /\d{1,2}\.\d{1,2}\.\d{1,2}/.test(s)) return true;
  if (/wita|wib|wit|pukul|am|pm/i.test(s)) return true;
  return false;
}

export function isLooksLikeServiceName(str?: string, serviceTitle?: string): boolean {
  if (!str) return false;
  const s = str.trim().toLowerCase();
  if (serviceTitle && s === serviceTitle.trim().toLowerCase()) return true;
  if (s.startsWith('laporan bulanan') || s.startsWith('layanan') || s.startsWith('permohonan') || s.startsWith('rekomendasi')) return true;
  return false;
}

/**
 * Memeriksa apakah berkas merupakan berkas fisik/unggahan asli dari pemohon dengan ketaatan 100%.
 * Berkas yang BUKAN berkas upload pemohon (seperti Google Sheets, Google Forms, Google Docs non-file,
 * folder Google Drive, dokumen digital bawaan, atau entri tanpa payload file fisik) langsung dieliminasi.
 */
export function isPureUploadedFile(f: any): boolean {
  if (!f) return false;

  // 1. Berkas fisik WAJIB memiliki data biner nyata (dataUrl / chunk) atau tautan simpanan cloud riil (Supabase / Drive / Firebase Storage)
  const hasAppStorage = Boolean(
    f.supabaseStorageUrl ||
    f.cloudStorageUrl ||
    f.fileChunkId ||
    (f.dataUrl && f.dataUrl.length > 50 && !f.googleDriveViewUrl)
  );
  if (hasAppStorage) {
    // Berkas yang diunggah langsung ke Supabase Storage / Cloud Storage / Chunked Storage / DataURL app adalah unggahan asli pemohon
    return true;
  }

  const hasPayload = Boolean(
    (f.dataUrl && f.dataUrl.length > 50) || 
    f.googleDriveFileId ||
    f.googleDriveViewUrl || 
    f.googleDriveDownloadUrl
  );
  if (!hasPayload) {
    return false;
  }

  const rawUrl = (
    f.supabaseStorageUrl ||
    f.googleDriveViewUrl || 
    f.googleDriveDownloadUrl || 
    f.cloudStorageUrl || 
    f.url || 
    (typeof f === 'string' ? f : '')
  ).toLowerCase();
  
  // 2. Dokumen digital dan tautan web yang BUKAN berkas upload pemohon -> langsung dihapus 100%
  if (
    rawUrl.includes('docs.google.com/spreadsheets') ||
    rawUrl.includes('docs.google.com/forms') ||
    rawUrl.includes('docs.google.com/document') ||
    rawUrl.includes('docs.google.com/presentation') ||
    rawUrl.includes('/folders/') ||
    rawUrl.includes('drive.google.com/drive/folders')
  ) {
    return false;
  }

  // 3. Nama file atau label yang mengindikasikan spreadsheet / formulir tanggapan / dokumen digital / arsip bawaan
  const name = (f.fileName || '').toLowerCase();
  const label = (f.label || '').toLowerCase();
  const fieldName = (f.fieldName || '').toLowerCase();
  const combined = `${name} ${label} ${fieldName}`;

  const forbiddenTerms = [
    'spreadsheet',
    'formulir tanggapan',
    'form responses',
    'dokumen digital',
    'arsip digital',
    'arsip berkas digital',
    'arsip berkas',
    'dokumen bawaan',
    'berkas bawaan',
    'dokumen sistem',
    'sample',
    'dummy',
    'template'
  ];

  for (const term of forbiddenTerms) {
    if (combined.includes(term)) {
      return false;
    }
  }

  return true;
}

export function repairSubmissionFields(sub: SubmissionRecord): SubmissionRecord {
  let changed = false;
  let applicantName = sub.applicantName;
  let phone = sub.phone;

  // Resolve district
  let district = sub.district || sub.formData?.district || sub.formData?.['Tempat Tugas (Kecamatan)'] || sub.formData?.kecamatan;
  if (district) {
    district = district.replace(/^Kec\.?\s*/i, '').trim();
    if (district !== sub.district) {
      changed = true;
    }
  }

  // Auto-fill KUA institutionName automatically ("yang tanda centang buat otomatis tertulis nama KUA nya")
  let institutionName = resolveAutoKuaName(district, sub.institutionName);
  if (institutionName !== sub.institutionName) {
    changed = true;
  }

  // Check if applicantName looks like a service title or is generic ("yang tanda dalam kotak dihapus")
  if (isLooksLikeServiceName(applicantName, sub.serviceTitle) || !applicantName || applicantName === 'Pemohon Layanan') {
    const candidate = (
      sub.formData?.applicantName ||
      sub.formData?.['Nama Lengkap Penyuluh'] ||
      sub.formData?.['Nama Lengkap'] ||
      sub.formData?.['Nama Pemohon'] ||
      sub.formData?.nama ||
      sub.formData?.['Nama Pengirim / Kepala KUA / Petugas'] ||
      sub.formData?.penyuluhName ||
      sub.formData?.name
    );
    if (candidate && !isLooksLikeServiceName(candidate, sub.serviceTitle) && candidate.trim() !== '-') {
      applicantName = candidate.trim();
      changed = true;
    } else {
      // Hapus teks judul layanan yang salah masuk ke kotak nama pemohon
      applicantName = '-';
      changed = true;
    }
  }

  // Check if phone has no digits or looks like date/timestamp or equals applicantName
  const hasDigits = /\d/.test(phone || '');
  if (!hasDigits || isTimestampOrDateString(phone) || (applicantName && phone.trim().toLowerCase() === applicantName.trim().toLowerCase())) {
    const candidatePhone = (
      sub.formData?.phone ||
      sub.formData?.['No WhatsApp Aktif'] ||
      sub.formData?.['No. WhatsApp / HP'] ||
      sub.formData?.['No WhatsApp'] ||
      sub.formData?.['No HP / WhatsApp Petugas KUA'] ||
      sub.formData?.whatsapp ||
      sub.formData?.noHp
    );
    if (candidatePhone && /\d/.test(candidatePhone) && !isTimestampOrDateString(candidatePhone)) {
      phone = candidatePhone.trim();
      changed = true;
    } else {
      phone = '-';
      changed = true;
    }
  }

  // Kosongkan catatan admin yang akan terkirim ke WA pemohon ("bukan dirapikan tapi kosongkan untuk catatan admin yang akan terkirim ke WA pemohon")
  let officerNotes = '';
  if (sub.officerNotes) {
    officerNotes = '';
    changed = true;
  }

  // HANYA simpan berkas yang diupload oleh pemohon (bukan berkas dokumen digital/spreadsheet/folder)
  // Berkas dari dokumen digital langsung dihapus secara otomatis tanpa perlu manual
  const originalFiles = Array.isArray(sub.files) ? sub.files : [];
  const files = originalFiles.filter(isPureUploadedFile);
  if (files.length !== originalFiles.length) {
    changed = true;
  }

  if (!changed) return sub;
  return {
    ...sub,
    applicantName,
    phone,
    district: district || sub.district,
    institutionName,
    officerNotes,
    files
  };
}

/**
 * Ekstraksi komprehensif seluruh tautan Google Drive / Google Docs / Cloud dari suatu objek permohonan.
 * Memindai sub.formData (secara rekursif termasuk array & nested object), sub.fileUrls, sub.driveUrl,
 * sub.googleDriveUrl, sub.link, sub.berkas, sub.tautan, sub.laporan, sub.notes, dll.
 */
/**
 * Ekstraksi berkas yang diupload oleh pemohon untuk diperiksa oleh petugas verifikator.
 * Berkas yang dimaksud HANYA berkas yang diunggah oleh pemohon (bukan dokumen digital/spreadsheet/template).
 */
export function extractAllDriveFilesFromSubmission(sub: any): UploadedFileInfo[] {
  if (!sub) return [];
  
  // 1. Normalisasi berkas yang sudah ada di sub.files (yang diunggah pemohon)
  const existingFiles: UploadedFileInfo[] = (Array.isArray(sub.files) ? sub.files : []).filter((f: any) => {
    if (!f) return false;
    const rawUrl = (f.googleDriveViewUrl || f.url || (typeof f === 'string' ? f : '')).toLowerCase();
    // Abaikan tautan dokumen digital seperti spreadsheet, google forms, google docs non-file, atau folder
    if (
      rawUrl.includes('docs.google.com/spreadsheets') ||
      rawUrl.includes('docs.google.com/forms') ||
      rawUrl.includes('docs.google.com/document') ||
      rawUrl.includes('docs.google.com/presentation') ||
      rawUrl.includes('/folders/') ||
      rawUrl.includes('drive.google.com/drive/folders')
    ) {
      return false;
    }
    return isPureUploadedFile(f);
  }).map((f: any, idx: number) => {
    const rawUrl = f.googleDriveViewUrl || f.url || (typeof f === 'string' ? f : undefined);
    const isDrive = rawUrl && (rawUrl.includes('drive.google.com') || rawUrl.includes('docs.google.com'));
    
    let viewUrl = f.googleDriveViewUrl;
    let dlUrl = f.googleDriveDownloadUrl;
    if (rawUrl && !viewUrl) {
      viewUrl = rawUrl.startsWith('http') ? rawUrl : `https://${rawUrl}`;
    }
    if (viewUrl && isDrive && !dlUrl) {
      if (viewUrl.includes('/view')) {
        dlUrl = viewUrl.replace('/view', '/export?format=pdf');
      } else if (viewUrl.includes('open?id=')) {
        const fid = viewUrl.match(/id=([a-zA-Z0-9_-]+)/)?.[1];
        if (fid) dlUrl = `https://drive.google.com/uc?export=download&id=${fid}`;
      } else if (viewUrl.includes('/file/d/')) {
        const fid = viewUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/)?.[1];
        if (fid) dlUrl = `https://drive.google.com/uc?export=download&id=${fid}`;
      }
    }

    return {
      fieldName: f.fieldName || `file_${idx + 1}`,
      label: f.label || f.fileName || `Berkas Unggahan ${idx + 1}`,
      fileName: f.fileName || `Berkas_Upload_${idx + 1}.pdf`,
      fileSize: (typeof f.fileSize === 'number' && !isNaN(f.fileSize) && f.fileSize > 0) ? f.fileSize : 1024 * 1024,
      fileType: f.fileType || 'application/pdf',
      uploadedAt: f.uploadedAt || sub.submittedAt || new Date().toISOString(),
      dataUrl: f.dataUrl,
      supabaseStorageUrl: f.supabaseStorageUrl,
      supabaseStoragePath: f.supabaseStoragePath,
      fileChunkId: f.fileChunkId,
      fileChunkCount: f.fileChunkCount,
      googleDriveFileId: f.googleDriveFileId,
      googleDriveViewUrl: viewUrl,
      googleDriveDownloadUrl: dlUrl,
      cloudStorageUrl: f.cloudStorageUrl
    };
  });

  const foundCandidates: { url: string; label: string; fieldName: string; originalFileName?: string }[] = [];

  const addCandidate = (rawVal: any, rawLabel?: string, rawField?: string) => {
    if (!rawVal) return;
    if (typeof rawVal !== 'string') {
      if (Array.isArray(rawVal)) {
        rawVal.forEach((item, idx) => addCandidate(item, `${rawLabel || 'Berkas'} ${idx + 1}`, rawField));
      } else if (typeof rawVal === 'object') {
        Object.entries(rawVal).forEach(([k, v]) => addCandidate(v, k, k));
      }
      return;
    }

    const text = rawVal.trim();
    if (!text) return;

    // Abaikan jika text adalah dokumen digital (spreadsheet, forms, docx/docs, slides, folder)
    if (
      text.includes('docs.google.com/spreadsheets') || 
      text.includes('docs.google.com/forms') ||
      text.includes('docs.google.com/document') ||
      text.includes('docs.google.com/presentation') ||
      text.includes('/folders/')
    ) {
      return;
    }

    // Deteksi pola standar Google Form upload: "Nama_File.pdf (https://drive.google.com/open?id=...)"
    const gFormMatch = text.match(/^(.+?)\s*\((https?:\/\/[^\)]+)\)$/);
    if (gFormMatch) {
      const explicitName = gFormMatch[1].trim();
      const explicitUrl = gFormMatch[2].trim();
      if (
        !explicitUrl.includes('spreadsheets') && 
        !explicitUrl.includes('forms') && 
        !explicitUrl.includes('document') &&
        !explicitUrl.includes('/folders/') &&
        !foundCandidates.some(c => c.url.toLowerCase() === explicitUrl.toLowerCase())
      ) {
        foundCandidates.push({
          url: explicitUrl,
          label: explicitName || rawLabel || 'Berkas Upload Pemohon',
          fieldName: rawField || 'upload_file',
          originalFileName: explicitName
        });
      }
      return;
    }

    // Ekstraksi hanya URL berkas Google Drive / Cloud yang valid
    const urlPattern = /(?:https?:\/\/|drive\.google\.com\/)[^\s,;"'<>\)\]]+/gi;
    const matches: string[] = (text.match(urlPattern) as string[] | null) || [];

    matches.forEach((u) => {
      let clean = u.replace(/[.,;:\)\]"'>]+$/, '').trim();
      if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
        clean = `https://${clean}`;
      }

      // Pastikan bukan link dokumen digital, spreadsheet, form, atau folder
      if (
        clean.includes('spreadsheets') || 
        clean.includes('docs.google.com/forms') ||
        clean.includes('docs.google.com/document') ||
        clean.includes('docs.google.com/presentation') ||
        clean.includes('/folders/')
      ) {
        return;
      }

      if (!foundCandidates.some(c => c.url.toLowerCase() === clean.toLowerCase())) {
        const cleanLabel = (rawLabel || '')
          .replace(/_/g, ' ')
          .replace(/^col\s*\d+\s*/i, '')
          .replace(/^[0-9]+\.\s*/, '')
          .trim();
        foundCandidates.push({
          url: clean,
          label: cleanLabel || 'Berkas Upload Pemohon',
          fieldName: rawField || 'upload_file'
        });
      }
    });
  };

  // Pindai sub.formData, sub.fileUrls, dll untuk menemukan berkas yang diunggah
  if (sub.formData && typeof sub.formData === 'object') {
    Object.entries(sub.formData).forEach(([k, v]) => {
      addCandidate(v, k, k);
    });
  }
  if (sub.fileUrls) {
    addCandidate(sub.fileUrls, 'Berkas Upload', 'fileUrls');
  }

  // Bangun daftar berkas terverifikasi
  const resultFiles = [...existingFiles];

  foundCandidates.forEach((candidate) => {
    const u = candidate.url;
    if (!u) return; // Hanya berkas riil dengan link/data yang diupload

    const alreadyListed = resultFiles.some((ef) => {
      if (candidate.originalFileName && ef.fileName && ef.fileName.toLowerCase() === candidate.originalFileName.toLowerCase()) return true;
      if (u && ef.googleDriveViewUrl && ef.googleDriveViewUrl.toLowerCase() === u.toLowerCase()) return true;
      if (u && ef.googleDriveDownloadUrl && ef.googleDriveDownloadUrl.toLowerCase() === u.toLowerCase()) return true;
      
      const getFileId = (str?: string) => {
        if (!str) return null;
        const m = str.match(/\/file\/d\/([a-zA-Z0-9_-]+)/) || str.match(/id=([a-zA-Z0-9_-]+)/) || str.match(/\/folders\/([a-zA-Z0-9_-]+)/);
        return m ? m[1] : null;
      };
      const candId = getFileId(u);
      const efId = getFileId(ef.googleDriveViewUrl) || ef.googleDriveFileId;
      if (candId && efId && candId === efId) return true;
      return false;
    });

    if (!alreadyListed) {
      const isDrive = !!(u && u.includes('drive.google.com'));
      const isFolder = !!(u && (u.includes('/folders/') || u.includes('drive.google.com/drive/folders')));
      if (isFolder) {
        // Folder Google Drive bukan berkas unggahan asli, jangan ditambahkan
        return;
      }
      const isImage = !!(u && /\.(jpe?g|png|webp|gif)($|\?)/i.test(u)) || (candidate.originalFileName && /\.(jpe?g|png|webp|gif)$/i.test(candidate.originalFileName));

      let downloadUrl: string | undefined = undefined;
      if (isDrive && u) {
        if (u.includes('/view')) {
          downloadUrl = u.replace('/view', '/export?format=pdf');
        } else if (u.includes('open?id=')) {
          const fid = u.match(/id=([a-zA-Z0-9_-]+)/)?.[1];
          if (fid) {
            downloadUrl = `https://drive.google.com/uc?export=download&id=${fid}`;
          }
        } else if (u.includes('/file/d/')) {
          const fid = u.match(/\/file\/d\/([a-zA-Z0-9_-]+)/)?.[1];
          if (fid) {
            downloadUrl = `https://drive.google.com/uc?export=download&id=${fid}`;
          }
        }
      }

      const fileNum = resultFiles.length + 1;
      const baseLabel = candidate.label || `Berkas Upload ${fileNum}`;
      let ext = isImage ? 'jpg' : 'pdf';
      let mimeType = isImage ? 'image/jpeg' : 'application/pdf';

      const safeName = (candidate.originalFileName || baseLabel)
        .replace(/[^a-zA-Z0-9_\-\s]/g, '')
        .trim()
        .replace(/\s+/g, '_')
        .substring(0, 40);

      const candidateObj: UploadedFileInfo = {
        fieldName: candidate.fieldName ? `${candidate.fieldName}_${fileNum}` : `file_${fileNum}`,
        label: baseLabel,
        fileName: candidate.originalFileName || `${safeName || 'Berkas_Upload'}_${fileNum}.${ext}`,
        fileSize: 1024 * 1024,
        fileType: mimeType,
        uploadedAt: sub.submittedAt || new Date().toISOString(),
        googleDriveViewUrl: u || undefined,
        googleDriveDownloadUrl: downloadUrl
      };

      if (isPureUploadedFile(candidateObj)) {
        resultFiles.push(candidateObj);
      }
    }
  });

  return resultFiles.filter(isPureUploadedFile);
}

// In-memory cache for synchronous render
let cachedSubmissions: SubmissionRecord[] = [];
let cachedSurveys: SurveyRecord[] = [];

export const DB_TOTAL_ROWS_KEY = 'malabbiri_db_total_rows_v2';
export const RAW_DB_SUBMISSIONS_KEY = 'malabbiri_raw_db_submissions_v2';

let cachedRawDbSubmissions: SubmissionRecord[] = [];

// Initialize memory cache from localStorage
try {
  if (typeof window !== 'undefined' && window.localStorage) {
    // Purge deprecated old cached keys immediately
    ['malabbiri_submissions_v1', 'malabbiri_submissions_v2', 'malabbiri_submissions'].forEach((oldKey) => {
      try { localStorage.removeItem(oldKey); } catch (e) { /* ignore */ }
    });

    const rawSubs = localStorage.getItem(SUBMISSIONS_KEY);
    if (rawSubs) {
      const parsed: SubmissionRecord[] = JSON.parse(rawSubs);
      if (parsed && parsed.length > 0) {
        cachedSubmissions = parsed.map(repairSubmissionFields);
      } else {
        cachedSubmissions = INITIAL_SUBMISSIONS.map(repairSubmissionFields);
        try {
          localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(cachedSubmissions));
        } catch (e) { /* ignore */ }
      }
    } else {
      cachedSubmissions = INITIAL_SUBMISSIONS.map(repairSubmissionFields);
      try {
        localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(cachedSubmissions));
      } catch (e) { /* ignore */ }
    }

    const rawSurveys = localStorage.getItem(SURVEYS_KEY);
    if (rawSurveys) {
      cachedSurveys = JSON.parse(rawSurveys);
    } else {
      cachedSurveys = [];
      localStorage.setItem(SURVEYS_KEY, JSON.stringify([]));
    }

    const rawDb = localStorage.getItem(RAW_DB_SUBMISSIONS_KEY);
    if (rawDb) {
      cachedRawDbSubmissions = JSON.parse(rawDb);
    }
  }
} catch (err) {
  console.warn('Local storage init error:', err);
}

export function getStoredRawDbSubmissions(): SubmissionRecord[] {
  return [...cachedRawDbSubmissions];
}

export function saveRawDbSubmissions(list: SubmissionRecord[]): void {
  cachedRawDbSubmissions = list;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const lightList = list.slice(0, 1500).map(s => ({
        ...s,
        files: (s.files || []).map(f => {
          const c = { ...f };
          delete c.dataUrl;
          return c;
        })
      }));
      localStorage.setItem(RAW_DB_SUBMISSIONS_KEY, JSON.stringify(lightList));
    }
  } catch (e) {}
}

export function getStoredDbTotalRows(): number {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const val = localStorage.getItem(DB_TOTAL_ROWS_KEY);
      if (val) return parseInt(val, 10);
    }
  } catch (e) {}
  return 1169;
}

export function saveStoredDbTotalRows(count: number): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      localStorage.setItem(DB_TOTAL_ROWS_KEY, count.toString());
    }
  } catch (e) {}
}

// Event listeners for real-time reactivity
type SubmissionsListener = (submissions: SubmissionRecord[]) => void;
type SurveysListener = (surveys: SurveyRecord[]) => void;

const submissionsListeners: Set<SubmissionsListener> = new Set();
const surveysListeners: Set<SurveysListener> = new Set();

function notifySubmissionsListeners() {
  submissionsListeners.forEach((cb) => {
    try {
      cb([...cachedSubmissions]);
    } catch (e) {
      console.error('Error in submission listener:', e);
    }
  });
}

function notifySurveysListeners() {
  surveysListeners.forEach((cb) => {
    try {
      cb([...cachedSurveys]);
    } catch (e) {
      console.error('Error in survey listener:', e);
    }
  });
}

export function subscribeToSubmissions(listener: SubmissionsListener): () => void {
  submissionsListeners.add(listener);
  // Send current cached data immediately
  listener([...cachedSubmissions]);
  return () => {
    submissionsListeners.delete(listener);
  };
}

export function subscribeToSurveys(listener: SurveysListener): () => void {
  surveysListeners.add(listener);
  listener([...cachedSurveys]);
  return () => {
    surveysListeners.delete(listener);
  };
}

/**
 * Strips undefined values and prevents huge base64 strings from exceeding Firestore 1MB limits
 */
function sanitizeForFirestore<T extends Record<string, any>>(obj: T): T {
  const sanitized: any = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) {
      continue;
    }
    if (key === 'files' && Array.isArray(value)) {
      sanitized[key] = value.map((file) => {
        const copy = { ...file };
        // If dataUrl is larger than 300KB, remove it from the Firestore doc to ensure safe cloud sync
        if (copy.dataUrl && copy.dataUrl.length > 300000) {
          delete copy.dataUrl;
        }
        return copy;
      });
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      sanitized[key] = sanitizeForFirestore(value);
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

// Start real-time synchronization with Firestore & Supabase
let isSyncInitialized = false;
let unsubscribeSupabaseRealtime: (() => void) | null = null;

function mergeFileLists(primaryFiles: UploadedFileInfo[] = [], secondaryFiles: UploadedFileInfo[] = []): UploadedFileInfo[] {
  const filePool = [...primaryFiles].filter(isPureUploadedFile);
  secondaryFiles.filter(isPureUploadedFile).forEach((sf) => {
    const matchIndex = filePool.findIndex(
      (pf) =>
        (pf.fileName === sf.fileName && pf.fieldName === sf.fieldName) ||
        (pf.supabaseStorageUrl && sf.supabaseStorageUrl && pf.supabaseStorageUrl === sf.supabaseStorageUrl) ||
        (pf.googleDriveViewUrl && sf.googleDriveViewUrl && pf.googleDriveViewUrl.toLowerCase() === sf.googleDriveViewUrl.toLowerCase())
    );
    if (matchIndex >= 0) {
      filePool[matchIndex] = {
        ...sf,
        ...filePool[matchIndex],
        supabaseStorageUrl: filePool[matchIndex].supabaseStorageUrl || sf.supabaseStorageUrl,
        supabaseStoragePath: filePool[matchIndex].supabaseStoragePath || sf.supabaseStoragePath,
        googleDriveFileId: filePool[matchIndex].googleDriveFileId || sf.googleDriveFileId,
        googleDriveViewUrl: filePool[matchIndex].googleDriveViewUrl || sf.googleDriveViewUrl,
        googleDriveDownloadUrl: filePool[matchIndex].googleDriveDownloadUrl || sf.googleDriveDownloadUrl,
        cloudStorageUrl: filePool[matchIndex].cloudStorageUrl || sf.cloudStorageUrl,
        fileChunkId: filePool[matchIndex].fileChunkId || sf.fileChunkId,
        fileChunkCount: filePool[matchIndex].fileChunkCount || sf.fileChunkCount,
        dataUrl: filePool[matchIndex].dataUrl || sf.dataUrl
      };
    } else {
      filePool.push(sf);
    }
  });
  return filePool.filter(isPureUploadedFile);
}

function mergeSubmissionLists(baseList: SubmissionRecord[], incomingList: SubmissionRecord[]): SubmissionRecord[] {
  const mergedMap = new Map<string, SubmissionRecord>();

  baseList.forEach((item) => {
    if (!item?.id) return;
    mergedMap.set(item.id.toUpperCase(), repairSubmissionFields(item));
  });

  incomingList.forEach((rawIncoming) => {
    if (!rawIncoming?.id) return;
    const incoming = repairSubmissionFields(rawIncoming);
    const key = incoming.id.toUpperCase();
    const existing = mergedMap.get(key);

    if (!existing) {
      mergedMap.set(key, incoming);
      return;
    }

    const existingHistoryLen = Array.isArray(existing.statusHistory) ? existing.statusHistory.length : 0;
    const incomingHistoryLen = Array.isArray(incoming.statusHistory) ? incoming.statusHistory.length : 0;
    const preferIncomingStatus = incomingHistoryLen >= existingHistoryLen;

    const mergedRecord: SubmissionRecord = repairSubmissionFields({
      ...(preferIncomingStatus ? existing : incoming),
      ...(preferIncomingStatus ? incoming : existing),
      files: mergeFileLists(incoming.files, existing.files),
      statusHistory: incomingHistoryLen >= existingHistoryLen ? incoming.statusHistory : existing.statusHistory
    });

    mergedMap.set(key, mergedRecord);
  });

  const combined = Array.from(mergedMap.values());
  combined.sort((a, b) => parseDateSafe(b.submittedAt).getTime() - parseDateSafe(a.submittedAt).getTime());
  return combined;
}

function persistLightLocalCache(combinedList: SubmissionRecord[]) {
  cachedSubmissions = combinedList;
  try {
    const lightCombined = combinedList.map((sub) => ({
      ...sub,
      files: (sub.files || []).map((f) => {
        const copy = { ...f };
        delete copy.dataUrl;
        return copy;
      })
    }));
    localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(lightCombined));
  } catch (e) {
    // ignore
  }
  notifySubmissionsListeners();
}

function bindSupabaseRealtimeChannel() {
  if (unsubscribeSupabaseRealtime) {
    unsubscribeSupabaseRealtime();
    unsubscribeSupabaseRealtime = null;
  }
  if (!isSupabaseConfigured()) return;

  unsubscribeSupabaseRealtime = subscribeToSupabaseRealtime(
    () => {
      fetchSubmissionsFromSupabase().then((supaList) => {
        if (supaList.length > 0) {
          const deletedIds = getDeletedSubmissionIds();
          const filteredSupa = supaList.filter((s) => s?.id && !deletedIds.has(s.id.toUpperCase()));
          const combined = mergeSubmissionLists(cachedSubmissions, filteredSupa);
          persistLightLocalCache(combined);
        }
      }).catch(() => {});
    },
    () => {
      fetchSurveysFromSupabase().then((supaSurveys) => {
        if (supaSurveys.length > 0) {
          const map = new Map<string, SurveyRecord>();
          cachedSurveys.forEach((s) => map.set(s.id, s));
          supaSurveys.forEach((s) => map.set(s.id, s));
          const merged = Array.from(map.values()).sort(
            (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          );
          cachedSurveys = merged;
          try {
            localStorage.setItem(SURVEYS_KEY, JSON.stringify(merged));
          } catch {}
          notifySurveysListeners();
        }
      }).catch(() => {});
    }
  );
}

export function initFirestoreSync() {
  if (isSyncInitialized || typeof window === 'undefined') return;
  isSyncInitialized = true;

  const submissionsRef = collection(db, 'submissions');
  const surveysRef = collection(db, 'surveys');

  // Muat konfigurasi Supabase dari Cloud & sinkronkan bila aktif
  loadSupabaseConfigFromCloud().then((cfg) => {
    if (cfg && cfg.enabled) {
      bindSupabaseRealtimeChannel();
      fetchSubmissionsFromSupabase().then((supaList) => {
        if (supaList.length > 0) {
          const deletedIds = getDeletedSubmissionIds();
          const filteredSupa = supaList.filter((s) => s?.id && !deletedIds.has(s.id.toUpperCase()));
          const combined = mergeSubmissionLists(cachedSubmissions, filteredSupa);
          persistLightLocalCache(combined);
        }
      }).catch(() => {});
    }
  }).catch(() => {});

  onSupabaseConfigChange((cfg) => {
    if (cfg && cfg.enabled) {
      bindSupabaseRealtimeChannel();
      fetchSubmissionsFromSupabase().then((supaList) => {
        if (supaList.length > 0) {
          const deletedIds = getDeletedSubmissionIds();
          const filteredSupa = supaList.filter((s) => s?.id && !deletedIds.has(s.id.toUpperCase()));
          const combined = mergeSubmissionLists(cachedSubmissions, filteredSupa);
          persistLightLocalCache(combined);
        }
      }).catch(() => {});
    } else if (unsubscribeSupabaseRealtime) {
      unsubscribeSupabaseRealtime();
      unsubscribeSupabaseRealtime = null;
    }
  });

  // Real-time listener for submissions across all devices (hanya aktif jika Supabase belum aktif agar hemat kuota baca Firestore harian)
  let unsubscribeFirestoreSubs: (() => void) | null = null;
  let unsubscribeFirestoreSurveys: (() => void) | null = null;

  const startFirestoreSnapshotListeners = () => {
    if (!unsubscribeFirestoreSubs) {
      try {
        const qSubmissions = query(submissionsRef);
        unsubscribeFirestoreSubs = onSnapshot(
          qSubmissions,
          (snapshot) => {
            const deletedIds = getDeletedSubmissionIds();
            const remoteList: SubmissionRecord[] = [];
            snapshot.forEach((d) => {
              const item = d.data() as SubmissionRecord;
              if (item?.id && !deletedIds.has(item.id.toUpperCase())) {
                remoteList.push(item);
              }
            });

            // Gabungkan file secara utuh agar supabaseStorageUrl, googleDriveViewUrl, cloudStorageUrl, fileChunkId, dan dataUrl TIDAK pernah hilang tertimpa
            const existingMap = new Map(cachedSubmissions.map((s) => [s.id.toUpperCase(), s]));
            const mergedList: SubmissionRecord[] = remoteList.map((remoteSub) => {
              const repairedRemote = repairSubmissionFields(remoteSub);
              const localSub = existingMap.get(remoteSub.id.toUpperCase());
              if (!localSub) return repairedRemote;

              return repairSubmissionFields({
                ...repairedRemote,
                files: mergeFileLists(repairedRemote.files, localSub.files)
              });
            });

            // CRITICAL: Jangan pernah menghapus permohonan lokal yang baru dibuat sebelum Firestore snapshot selesai menulis
            const remoteIds = new Set(remoteList.map((s) => s.id.toUpperCase()));
            const localUnsynced = cachedSubmissions
              .filter((s) => s && s.id && !remoteIds.has(s.id.toUpperCase()))
              .map(repairSubmissionFields);

            // Upload permohonan lokal yang belum tersimpan di Firestore ke cloud (maksimal 5 item di background)
            localUnsynced.slice(0, 5).forEach((unsyncedSub) => {
              try {
                const safeData = sanitizeForFirestore(unsyncedSub);
                setDoc(doc(db, 'submissions', unsyncedSub.id), safeData, { merge: true }).catch(() => {});
              } catch (e) {}
            });

            const combinedList = mergeSubmissionLists(localUnsynced, mergedList);

            cachedSubmissions = combinedList;
            try {
              const lightCombined = combinedList.map((sub) => ({
                ...sub,
                files: (sub.files || []).map((f) => {
                  const copy = { ...f };
                  delete copy.dataUrl;
                  return copy;
                })
              }));
              localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(lightCombined));
            } catch (e) {
              // ignore
            }
            notifySubmissionsListeners();
          },
          (error) => {
            try {
              handleFirestoreError(error, OperationType.LIST, 'submissions');
            } catch (e) {
              console.warn('Falling back to cached submissions:', e);
            }
          }
        );
      } catch (err) {
        console.error('Failed to bind submissions snapshot listener:', err);
      }
    }

    if (!unsubscribeFirestoreSurveys) {
      try {
        const qSurveys = query(surveysRef);
        unsubscribeFirestoreSurveys = onSnapshot(
          qSurveys,
          (snapshot) => {
            const remoteList: SurveyRecord[] = [];
            snapshot.forEach((d) => {
              remoteList.push(d.data() as SurveyRecord);
            });

            remoteList.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
            cachedSurveys = remoteList;
            try {
              localStorage.setItem(SURVEYS_KEY, JSON.stringify(remoteList));
            } catch (e) {
              // ignore
            }
            notifySurveysListeners();
          },
          (error) => {
            try {
              handleFirestoreError(error, OperationType.LIST, 'surveys');
            } catch (e) {
              console.warn('Falling back to cached surveys:', e);
            }
          }
        );
      } catch (err) {
        console.error('Failed to bind surveys snapshot listener:', err);
      }
    }
  };

  // Jika Supabase belum terhubung di awal, aktifkan listener Firestore; bila Supabase aktif, hemat kuota Firestore
  if (!isSupabaseConfigured()) {
    startFirestoreSnapshotListeners();
  }

  onSupabaseConfigChange((cfg) => {
    if (!cfg || !cfg.enabled) {
      startFirestoreSnapshotListeners();
    } else {
      if (unsubscribeFirestoreSubs) {
        unsubscribeFirestoreSubs();
        unsubscribeFirestoreSubs = null;
      }
      if (unsubscribeFirestoreSurveys) {
        unsubscribeFirestoreSurveys();
        unsubscribeFirestoreSurveys = null;
      }
    }
  });
}

// Automatically trigger sync when imported
if (typeof window !== 'undefined') {
  initFirestoreSync();
}

export function getStoredSubmissions(): SubmissionRecord[] {
  return [...cachedSubmissions];
}

/**
 * Mengambil langsung permohonan terkini dari Cloud (Supabase & Firestore server - bypass cache lokal)
 * Menjamin 100% konsistensi real-time di seluruh perangkat (HP, Laptop, PC, dsb)
 */
export async function fetchSubmissionsDirectFromCloud(includeFirestore: boolean = false): Promise<SubmissionRecord[]> {
  try {
    if (!isSupabaseConfigured()) {
      await Promise.race([
        loadSupabaseConfigFromCloud(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500))
      ]).catch(() => null);
    }

    const supabaseReady = isSupabaseConfigured();
    const shouldQueryFirestore = includeFirestore || !supabaseReady;

    const [firestoreRes, supabaseRes] = await Promise.allSettled([
      shouldQueryFirestore
        ? getDocsFromServer(collection(db, 'submissions'))
        : Promise.resolve(null),
      supabaseReady ? fetchSubmissionsFromSupabase() : Promise.resolve([] as SubmissionRecord[])
    ]);

    const firestoreList: SubmissionRecord[] = [];
    if (firestoreRes.status === 'fulfilled' && firestoreRes.value) {
      firestoreRes.value.forEach((d) => {
        firestoreList.push(d.data() as SubmissionRecord);
      });
    }

    const supabaseList: SubmissionRecord[] =
      supabaseRes.status === 'fulfilled' && Array.isArray(supabaseRes.value)
        ? supabaseRes.value
        : [];

    if (firestoreList.length > 0 || supabaseList.length > 0) {
      const deletedIds = getDeletedSubmissionIds();
      const filteredFirestore = firestoreList.filter((s) => s?.id && !deletedIds.has(s.id.toUpperCase()));
      const filteredSupabase = supabaseList.filter((s) => s?.id && !deletedIds.has(s.id.toUpperCase()));
      const mergedRemote = mergeSubmissionLists(filteredFirestore, filteredSupabase);
      const finalMerged = mergeSubmissionLists(cachedSubmissions, mergedRemote);
      persistLightLocalCache(finalMerged);
      return finalMerged;
    }
  } catch (err) {
    console.warn('Direct cloud fetch notice:', err);
  }
  return [...cachedSubmissions];
}

export function saveSubmissions(list: SubmissionRecord[]): void {
  cachedSubmissions = list;
  try {
    localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(list));
  } catch (err) {
    // If quota exceeded due to file dataUrls, store lightweight records in localStorage
    try {
      const lightList = list.map((sub) => ({
        ...sub,
        files: sub.files.map((f) => {
          const copy = { ...f };
          delete copy.dataUrl;
          return copy;
        })
      }));
      localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(lightList));
    } catch (innerErr) {
      console.warn('Could not cache submissions in localStorage:', innerErr);
    }
  }
  notifySubmissionsListeners();
}

export async function clearAllSubmissions(): Promise<void> {
  cachedSubmissions = [];
  
  // Wipe all known localStorage keys
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      ['malabbiri_submissions', 'malabbiri_submissions_v1', 'malabbiri_submissions_v2', 'malabbiri_submissions_v3'].forEach((k) => {
        try { localStorage.removeItem(k); } catch (e) { /* ignore */ }
      });
      localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify([]));
    }
  } catch (err) {
    console.error('Failed to clear submissions from localStorage:', err);
  }
  
  notifySubmissionsListeners();

  // Also remove from Firestore cloud
  try {
    const snapshot = await getDocs(collection(db, 'submissions'));
    if (!snapshot.empty) {
      const deletePromises = snapshot.docs.map((d) => deleteDoc(d.ref));
      await Promise.all(deletePromises);
    }
  } catch (err) {
    console.error('Firestore delete error:', err);
  }
}

export function generateSubmissionId(): string {
  const year = new Date().getFullYear();
  const randomNum = Math.floor(1000 + Math.random() * 9000);
  return `MLB-${year}-${randomNum}`;
}

export async function createNewSubmission(
  newRecord: Omit<SubmissionRecord, 'id' | 'verificationCode' | 'statusHistory'> & { id?: string }
): Promise<SubmissionRecord> {
  const id = newRecord.id || generateSubmissionId();
  const verificationCode = `VRF-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;

  const submission: SubmissionRecord = {
    ...newRecord,
    id,
    verificationCode,
    statusHistory: [
      {
        status: newRecord.status,
        timestamp: newRecord.submittedAt,
        note: 'Permohonan berhasil didaftarkan secara online ke basis data MALA\'BIRI',
        officerName: isSupabaseConfigured() ? 'Sistem Cloud Supabase & MALA\'BIRI' : 'Sistem Cloud MALA\'BIRI'
      }
    ]
  };

  // 1. Permanently preserve original raw file payloads into IndexedDB (non-blocking)
  if (submission.files && submission.files.length > 0) {
    submission.files.forEach((f) => {
      if (f.dataUrl) {
        storeFileInDb(generateFileKey(id, f.fileName, f.fieldName), f.dataUrl).catch((err) => {
          console.warn('IndexedDB write error for file:', err);
        });
      }
    });
  }

  // 2. Optimistically update local cache and notify immediately
  unmarkSubmissionIdDeleted(id);
  const updated = [submission, ...cachedSubmissions.filter((item) => item.id.toUpperCase() !== id.toUpperCase())];
  saveSubmissions(updated);

  // 3. Simpan ke Supabase & Firestore secara paralel dengan batas waktu aman agar tidak berputar-putar saat jaringan/kuota tersendat
  const safeData = sanitizeForFirestore(submission);
  const raceTimeout = <T,>(promise: Promise<T>, ms: number, timeoutVal: T): Promise<T> =>
    Promise.race([
      promise,
      new Promise<T>((resolve) => setTimeout(() => resolve(timeoutVal), ms))
    ]);

  const supabaseEnabled = isSupabaseConfigured();
  const supabasePromise = supabaseEnabled
    ? raceTimeout(upsertSubmissionToSupabase(submission).catch(() => false), 8000, false)
    : Promise.resolve(false);

  const firestoreWritePromise = setDoc(doc(db, 'submissions', id), safeData)
    .then(() => 'ok' as const)
    .catch((err) => {
      console.error('Failed to write submission to Firestore:', err);
      // Coba ulang di latar belakang tanpa memblokir layar pemohon
      setDoc(doc(db, 'submissions', id), safeData, { merge: true }).catch((retryErr) => {
        try {
          handleFirestoreError(retryErr, OperationType.CREATE, `submissions/${id}`);
        } catch {
          // logged
        }
      });
      return 'error' as const;
    });

  // Tunggu Supabase selesai (maks 8s); untuk Firestore tunggu maksimal 4s jika Supabase aktif (atau 6s jika tidak)
  const [supabaseSaved] = await Promise.all([
    supabasePromise,
    raceTimeout(firestoreWritePromise, supabaseEnabled ? 4000 : 6000, 'timeout' as const)
  ]);

  if (supabaseEnabled && !supabaseSaved) {
    // Pastikan tetap mencoba ulang sinkronisasi Supabase di latar belakang jika timeout sementara
    upsertSubmissionToSupabase(submission).catch(() => {});
  }

  return submission;
}

/**
 * Memperbarui data & tautan berkas permohonan ke Cloud (Supabase + Firestore)
 */
export async function syncSubmissionRecordToCloud(submission: SubmissionRecord): Promise<void> {
  const index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === submission.id.toUpperCase());
  if (index >= 0) {
    cachedSubmissions[index] = submission;
  } else {
    cachedSubmissions = [submission, ...cachedSubmissions];
  }
  saveSubmissions([...cachedSubmissions]);

  const safeData = sanitizeForFirestore(submission);
  await Promise.allSettled([
    isSupabaseConfigured() ? upsertSubmissionToSupabase(submission) : Promise.resolve(false),
    setDoc(doc(db, 'submissions', submission.id), safeData, { merge: true })
  ]);
}

export async function deleteSubmission(id: string): Promise<boolean> {
  const upperId = id.toUpperCase();
  markSubmissionIdsDeleted([id]);
  cachedSubmissions = cachedSubmissions.filter((item) => item.id.toUpperCase() !== upperId);
  saveSubmissions([...cachedSubmissions]);
  if (cachedRawDbSubmissions.length > 0) {
    saveRawDbSubmissions(cachedRawDbSubmissions.filter((item) => item.id.toUpperCase() !== upperId));
  }

  // Delete from Supabase & Firestore
  await Promise.allSettled([
    isSupabaseConfigured() ? deleteSubmissionFromSupabase(id) : Promise.resolve(false),
    deleteDoc(doc(db, 'submissions', id))
  ]);
  return true;
}

export function updateSubmissionStatus(
  id: string,
  newStatus: ApplicationStatus,
  note: string,
  officerName: string,
  epaiGrade?: string
): SubmissionRecord | null {
  const index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === id.toUpperCase());
  if (index === -1) return null;

  const current = cachedSubmissions[index];
  const historyNote = epaiGrade 
    ? `${note ? note + ' ' : ''}[Penilaian Laporan: ${epaiGrade}]`
    : (note || `Status diperbarui menjadi ${newStatus}`);

  const updatedHistory = [
    ...current.statusHistory,
    {
      status: newStatus,
      timestamp: new Date().toISOString(),
      note: historyNote,
      officerName: officerName || 'Petugas Bimas Islam'
    }
  ];

  const updatedRecord: SubmissionRecord = {
    ...current,
    status: newStatus,
    officerNotes: note,
    statusHistory: updatedHistory,
    ...(epaiGrade ? { epaiGrade } : {})
  };

  // 1. Update local cache
  cachedSubmissions[index] = updatedRecord;
  saveSubmissions([...cachedSubmissions]);

  // 2. Persist to Supabase & Firestore cloud
  (async () => {
    const safeData = sanitizeForFirestore(updatedRecord);
    const results = await Promise.allSettled([
      isSupabaseConfigured() ? upsertSubmissionToSupabase(updatedRecord) : Promise.resolve(false),
      setDoc(doc(db, 'submissions', updatedRecord.id), safeData, { merge: true })
    ]);
    if (results[1].status === 'rejected') {
      console.error('Failed to update submission in Firestore:', results[1].reason);
      try {
        handleFirestoreError(results[1].reason, OperationType.UPDATE, `submissions/${updatedRecord.id}`);
      } catch {
        // error logged
      }
    }
  })();

  return updatedRecord;
}

/**
 * Resubmits revised files for an existing submission under the same Ticket Number.
 * Changes status from REVISION_NEEDED back to VERIFYING without creating a new application.
 */
export async function resubmitSubmissionRevision(
  id: string,
  updatedFiles: UploadedFileInfo[],
  applicantNote?: string
): Promise<SubmissionRecord | null> {
  const index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === id.toUpperCase());
  if (index === -1) return null;

  const current = cachedSubmissions[index];

  // 1. Store any new file dataUrls into IndexedDB permanently
  if (updatedFiles && updatedFiles.length > 0) {
    updatedFiles.forEach((f) => {
      if (f.dataUrl) {
        storeFileInDb(generateFileKey(current.id, f.fileName, f.fieldName), f.dataUrl).catch((err) => {
          console.warn('IndexedDB write error for revised file:', err);
        });
      }
    });
  }

  const revisionNoteText = applicantNote?.trim()
    ? `Pemohon telah mengunggah perbaikan berkas: "${applicantNote.trim()}". Berkas siap diverifikasi ulang.`
    : 'Pemohon telah mengunggah perbaikan berkas yang diminta. Berkas siap diverifikasi ulang.';

  const updatedHistory = [
    ...current.statusHistory,
    {
      status: 'VERIFYING' as ApplicationStatus,
      timestamp: new Date().toISOString(),
      note: revisionNoteText,
      officerName: 'Pemohon (Unggah Perbaikan)'
    }
  ];

  const updatedRecord: SubmissionRecord = {
    ...current,
    files: updatedFiles,
    status: 'VERIFYING',
    statusHistory: updatedHistory
  };

  // 2. Update local cache & localStorage
  cachedSubmissions[index] = updatedRecord;
  saveSubmissions([...cachedSubmissions]);

  // 3. Persist to Supabase & Firestore cloud (dengan batas waktu aman agar tidak macet)
  const safeData = sanitizeForFirestore(updatedRecord);
  const supabaseEnabled = isSupabaseConfigured();
  const raceTimeout = <T,>(promise: Promise<T>, ms: number, timeoutVal: T): Promise<T> =>
    Promise.race([
      promise,
      new Promise<T>((resolve) => setTimeout(() => resolve(timeoutVal), ms))
    ]);

  await Promise.all([
    supabaseEnabled
      ? raceTimeout(upsertSubmissionToSupabase(updatedRecord).catch(() => false), 8000, false)
      : Promise.resolve(false),
    raceTimeout(
      setDoc(doc(db, 'submissions', updatedRecord.id), safeData, { merge: true }).catch((err) => {
        console.error('Failed to update revised submission in Firestore:', err);
        try {
          handleFirestoreError(err, OperationType.UPDATE, `submissions/${updatedRecord.id}`);
        } catch {
          // error logged
        }
      }),
      supabaseEnabled ? 4000 : 6000,
      undefined
    )
  ]);

  return updatedRecord;
}

export function getStoredSurveys(): SurveyRecord[] {
  return [...cachedSurveys];
}

export function saveSurvey(survey: Omit<SurveyRecord, 'id' | 'createdAt'>): SurveyRecord {
  const id = `IKM-${new Date().getFullYear()}-${Math.floor(100 + Math.random() * 900)}`;
  const record: SurveyRecord = {
    ...survey,
    id,
    createdAt: new Date().toISOString()
  };

  // 1. Optimistic local cache
  cachedSurveys = [record, ...cachedSurveys];
  try {
    localStorage.setItem(SURVEYS_KEY, JSON.stringify(cachedSurveys));
  } catch (e) {
    console.error('Error saving survey locally', e);
  }
  notifySurveysListeners();

  // 2. Persist to Supabase & Firestore
  (async () => {
    const safe = sanitizeForFirestore(record);
    const results = await Promise.allSettled([
      isSupabaseConfigured() ? upsertSurveyToSupabase(record) : Promise.resolve(false),
      setDoc(doc(db, 'surveys', id), safe)
    ]);
    if (results[1].status === 'rejected') {
      console.error('Failed to save survey to Firestore:', results[1].reason);
      try {
        handleFirestoreError(results[1].reason, OperationType.CREATE, `surveys/${id}`);
      } catch {
        // error logged
      }
    }
  })();

  return record;
}

export function getServiceStatistics() {
  const submissions = getStoredSubmissions();
  const surveys = getStoredSurveys();

  const total = submissions.length;
  const approved = submissions.filter((s) => s.status === 'APPROVED' || s.status === 'COMPLETED').length;
  const inProcess = submissions.filter(
    (s) => s.status === 'SUBMITTED' || s.status === 'VERIFYING' || s.status === 'REVIEW'
  ).length;
  const revision = submissions.filter((s) => s.status === 'REVISION_NEEDED').length;

  const averageRating =
    surveys.length > 0
      ? (surveys.reduce((acc, curr) => acc + curr.overallRating, 0) / surveys.length).toFixed(1)
      : '5.0';

  const serviceCounts: Record<number, number> = {};
  submissions.forEach((s) => {
    serviceCounts[s.serviceId] = (serviceCounts[s.serviceId] || 0) + 1;
  });

  const districtCounts: Record<string, number> = {};
  submissions.forEach((s) => {
    if (s.district) {
      districtCounts[s.district] = (districtCounts[s.district] || 0) + 1;
    }
  });

  return {
    total,
    approved,
    inProcess,
    revision,
    averageRating,
    surveyCount: surveys.length,
    serviceCounts,
    districtCounts
  };
}

/**
 * Menyinkronkan atau mengimpor data permohonan dari Google Drive & Google Sheets
 * Mencegah duplikasi data, menggabungkan tautan berkas, menyimpan ke Firestore, dan memperbarui cache lokal
 */
export async function importOrSyncSubmissions(
  incomingSubmissions: SubmissionRecord[]
): Promise<{ added: number; updated: number; total: number }> {
  if (!incomingSubmissions || incomingSubmissions.length === 0) {
    return { added: 0, updated: 0, total: cachedSubmissions.length };
  }

  const deletedIds = getDeletedSubmissionIds();
  let added = 0;
  let updated = 0;
  const currentMap = new Map<string, SubmissionRecord>();
  cachedSubmissions.forEach(s => currentMap.set(s.id.toUpperCase(), s));

  const itemsToPersist: SubmissionRecord[] = [];

  for (const rawItem of incomingSubmissions) {
    if (!rawItem.id) continue;
    if (deletedIds.has(rawItem.id.toUpperCase())) continue;
    const item = repairSubmissionFields(rawItem);
    let key = item.id.toUpperCase();
    let existing = currentMap.get(key);

    // Jika nomor tiket sama tetapi nama pemohon berbeda nyata (bukan placeholder atau nama layanan),
    // berikan sub-identitas unik agar kedua pemohon tetap ada di sistem dan tidak saling tertimpa
    if (existing && existing.applicantName && item.applicantName &&
        existing.applicantName.toLowerCase() !== item.applicantName.toLowerCase() &&
        existing.applicantName !== '-' && item.applicantName !== '-' &&
        !isLooksLikeServiceName(item.applicantName, item.serviceTitle)) {
      key = `${key}-B`;
      item.id = key;
      existing = currentMap.get(key);
    }

    if (existing) {
      // Data sudah ada: perbarui tautan berkas Google Drive & perbaiki nama/telepon jika sebelumnya korup
      const mergedFiles = [...(existing.files || [])].filter(isPureUploadedFile);
      (item.files || []).filter(isPureUploadedFile).forEach(nf => {
        if (!mergedFiles.some(mf => mf.fileName === nf.fileName || (nf.googleDriveViewUrl && mf.googleDriveViewUrl === nf.googleDriveViewUrl))) {
          mergedFiles.push(nf);
        }
      });

      // Prioritize valid applicant name and phone
      const finalName = (!isLooksLikeServiceName(item.applicantName, item.serviceTitle) && item.applicantName && item.applicantName !== 'Pemohon Layanan')
        ? item.applicantName
        : (!isLooksLikeServiceName(existing.applicantName, existing.serviceTitle) ? existing.applicantName : item.applicantName);

      const finalPhone = (!isTimestampOrDateString(item.phone) && item.phone && item.phone !== '081234567890' && item.phone !== '-')
        ? item.phone
        : (!isTimestampOrDateString(existing.phone) && existing.phone !== '-' ? existing.phone : item.phone);

      const merged: SubmissionRecord = {
        ...existing,
        ...item,
        id: existing.id,
        verificationCode: existing.verificationCode || item.verificationCode,
        applicantName: finalName || existing.applicantName,
        phone: finalPhone || existing.phone,
        status: existing.status || item.status,
        statusHistory: existing.statusHistory && existing.statusHistory.length > 0 ? existing.statusHistory : item.statusHistory,
        files: mergedFiles.filter(isPureUploadedFile)
      };
      currentMap.set(key, merged);
      updated++;
    } else {
      // Data baru dari Google Drive/Sheet: tambahkan ke sistem dengan validasi berkas upload murni
      const cleanItem = repairSubmissionFields(item);
      currentMap.set(key, cleanItem);
      added++;
      itemsToPersist.push(cleanItem);
    }
  }

  const resultList = Array.from(currentMap.values());
  resultList.sort((a, b) => parseDateSafe(b.submittedAt).getTime() - parseDateSafe(a.submittedAt).getTime());

  cachedSubmissions = resultList;
  saveSubmissions(resultList);
  notifySubmissionsListeners();

  // Sinkronisasi asinkron di latar belakang ke Firestore (tanpa memblokir thread atau UI aplikasi)
  if (itemsToPersist.length > 0) {
    (async () => {
      try {
        const batch = itemsToPersist.slice(0, 30);
        for (const itm of batch) {
          try {
            const safeData = sanitizeForFirestore(itm);
            await setDoc(doc(db, 'submissions', itm.id), safeData, { merge: true });
          } catch (e) { /* ignore */ }
        }
      } catch (e) { /* ignore */ }
    })();
  }

  return { added, updated, total: resultList.length };
}

/**
 * Memperbarui nama pemohon dan nomor telepon langsung dari Panel Verifikasi
 */
export async function updateSubmissionApplicant(
  id: string,
  applicantName: string,
  phone: string,
  district?: string,
  institutionName?: string,
  address?: string
): Promise<SubmissionRecord | null> {
  const index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === id.toUpperCase());
  if (index === -1) return null;

  const existing = cachedSubmissions[index];
  const updated: SubmissionRecord = {
    ...existing,
    applicantName: applicantName.trim() || existing.applicantName,
    phone: phone.trim() || existing.phone,
    district: district !== undefined ? district : existing.district,
    institutionName: institutionName !== undefined ? institutionName : existing.institutionName,
    address: address !== undefined ? address : existing.address,
    formData: {
      ...(existing.formData || {}),
      applicantName: applicantName.trim() || existing.applicantName,
      phone: phone.trim() || existing.phone
    }
  };

  cachedSubmissions[index] = updated;
  saveSubmissions([...cachedSubmissions]);
  notifySubmissionsListeners();

  try {
    const safeData = sanitizeForFirestore(updated);
    await setDoc(doc(db, 'submissions', id), safeData, { merge: true });
  } catch (err) {
    console.error('Failed to update submission applicant in Firestore:', err);
  }

  return updated;
}

/**
 * Menautkan berkas atau folder Google Drive secara langsung ke permohonan yang ada di Panel Verifikasi
 */
export async function attachDriveFileToSubmission(
  submissionId: string,
  driveUrl: string,
  label?: string
): Promise<SubmissionRecord | null> {
  const index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === submissionId.toUpperCase());
  if (index === -1) return null;

  const current = cachedSubmissions[index];
  let cleanUrl = driveUrl.trim();
  if (!cleanUrl.startsWith('http://') && !cleanUrl.startsWith('https://')) {
    cleanUrl = `https://${cleanUrl}`;
  }

  const existingFiles = Array.isArray(current.files) ? [...current.files] : [];
  const fileNum = existingFiles.length + 1;

  const isDrive = cleanUrl.includes('drive.google.com') || cleanUrl.includes('docs.google.com');
  const isFolder = cleanUrl.includes('/folders/');
  const isSheet = cleanUrl.includes('docs.google.com/spreadsheets');
  const isDoc = cleanUrl.includes('docs.google.com/document');

  let downloadUrl: string | undefined = undefined;
  if (isDrive && !isFolder) {
    if (cleanUrl.includes('/view')) {
      downloadUrl = cleanUrl.replace('/view', '/export?format=pdf');
    } else if (cleanUrl.includes('open?id=')) {
      const fid = cleanUrl.match(/id=([a-zA-Z0-9_-]+)/)?.[1];
      if (fid) {
        downloadUrl = `https://drive.google.com/uc?export=download&id=${fid}`;
      }
    } else if (cleanUrl.includes('/file/d/')) {
      const fid = cleanUrl.match(/\/file\/d\/([a-zA-Z0-9_-]+)/)?.[1];
      if (fid) {
        downloadUrl = `https://drive.google.com/uc?export=download&id=${fid}`;
      }
    }
  }

  const cleanLabel = (label && label.trim()) || (current.serviceTitle ? `${current.serviceTitle}` : `Berkas Google Drive ${fileNum}`);
  let ext = 'pdf';
  let mimeType = 'application/pdf';
  if (isFolder) {
    ext = 'zip';
    mimeType = 'application/zip';
  } else if (isSheet) {
    ext = 'xlsx';
    mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  } else if (isDoc) {
    ext = 'docx';
    mimeType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }

  const safeName = cleanLabel
    .replace(/[^a-zA-Z0-9_\-\s]/g, '')
    .trim()
    .replace(/\s+/g, '_')
    .substring(0, 40);

  const newFile: UploadedFileInfo = {
    fieldName: `berkas_manual_drive_${Date.now()}_${fileNum}`,
    label: cleanLabel,
    fileName: `${safeName || 'Dokumen_Drive'}_${fileNum}.${ext}`,
    fileSize: 1024 * 1024,
    fileType: mimeType,
    uploadedAt: new Date().toISOString(),
    googleDriveViewUrl: cleanUrl,
    googleDriveDownloadUrl: downloadUrl
  };

  const updatedRecord: SubmissionRecord = {
    ...current,
    files: [...existingFiles, newFile],
    formData: {
      ...(current.formData || {}),
      googleDriveUrl: cleanUrl
    }
  };

  cachedSubmissions[index] = updatedRecord;
  saveSubmissions([...cachedSubmissions]);
  notifySubmissionsListeners();

  try {
    const safeData = sanitizeForFirestore(updatedRecord);
    await setDoc(doc(db, 'submissions', submissionId), safeData, { merge: true });
  } catch (err) {
    console.warn('Failed to update files in Firestore:', err);
  }

  return updatedRecord;
}

/**
 * Pindai seluruh data permohonan yang ada di sistem untuk memulihkan dan menautkan
 * berkas Google Drive secara instan ke Panel Verifikasi.
 */
export async function scanAndRecoverAllDriveFiles(): Promise<{ totalRecovered: number; affectedSubmissions: number }> {
  let totalRecovered = 0;
  let affectedSubmissions = 0;

  const updatedList = cachedSubmissions.map((sub) => {
    const beforeCount = Array.isArray(sub.files) ? sub.files.length : 0;
    const repaired = repairSubmissionFields(sub);
    const afterCount = Array.isArray(repaired.files) ? repaired.files.length : 0;

    if (afterCount > beforeCount) {
      totalRecovered += (afterCount - beforeCount);
      affectedSubmissions++;

      // Sync update to Firestore
      try {
        const safeData = sanitizeForFirestore(repaired);
        setDoc(doc(db, 'submissions', repaired.id), safeData, { merge: true }).catch(() => {});
      } catch (e) {
        // ignore
      }
    }
    return repaired;
  });

  if (affectedSubmissions > 0) {
    cachedSubmissions = updatedList;
    saveSubmissions(updatedList);
    notifySubmissionsListeners();
  }

  return { totalRecovered, affectedSubmissions };
}

/**
 * Menghapus satu atau banyak berkas dari permohonan secara bersih
 * (membersihkan juga dari formData & fileUrls agar tidak terangkat kembali).
 */
export async function removeFileFromSubmission(
  submissionId: string,
  fileIndex: number
): Promise<SubmissionRecord | null> {
  return removeMarkedFilesFromSubmission(submissionId, [fileIndex]);
}

/**
 * Menghapus semua berkas yang ditandai (berdasarkan daftar index)
 */
export async function removeMarkedFilesFromSubmission(
  submissionId: string,
  fileIndices: number[]
): Promise<SubmissionRecord | null> {
  const index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === submissionId.toUpperCase());
  if (index === -1) return null;

  const current = cachedSubmissions[index];
  const existingFiles = Array.isArray(current.files) ? [...current.files] : [];
  if (existingFiles.length === 0) return current;

  // Kumpulkan URL dan nama file yang dihapus untuk pembersihan referensi
  const removedFiles = fileIndices
    .filter(idx => idx >= 0 && idx < existingFiles.length)
    .map(idx => existingFiles[idx]);

  const targetUrls = new Set<string>();
  const targetNames = new Set<string>();
  removedFiles.forEach(f => {
    if (f.googleDriveViewUrl) targetUrls.add(f.googleDriveViewUrl.toLowerCase());
    if (f.googleDriveDownloadUrl) targetUrls.add(f.googleDriveDownloadUrl.toLowerCase());
    if (f.cloudStorageUrl) targetUrls.add(f.cloudStorageUrl.toLowerCase());
    if (f.fileName) targetNames.add(f.fileName.toLowerCase());
  });

  // Filter berkas yang tersisa
  const remainingFiles = existingFiles.filter((_, idx) => !fileIndices.includes(idx));

  // Bersihkan juga dari formData jika nilainya merujuk ke URL/nama file yang dihapus
  const updatedFormData = { ...(current.formData || {}) };
  Object.keys(updatedFormData).forEach(k => {
    const val = updatedFormData[k];
    if (typeof val === 'string') {
      const lower = val.toLowerCase();
      for (const u of targetUrls) {
        if (lower.includes(u)) {
          delete updatedFormData[k];
          break;
        }
      }
    }
  });

  // Bersihkan dari fileUrls jika ada
  let updatedFileUrls = current.fileUrls;
  if (typeof updatedFileUrls === 'string') {
    let lower = updatedFileUrls.toLowerCase();
    for (const u of targetUrls) {
      if (lower.includes(u)) {
        updatedFileUrls = undefined;
        break;
      }
    }
  }

  const updatedRecord: SubmissionRecord = {
    ...current,
    files: remainingFiles,
    formData: updatedFormData,
    fileUrls: updatedFileUrls
  };

  cachedSubmissions[index] = updatedRecord;
  saveSubmissions([...cachedSubmissions]);
  notifySubmissionsListeners();

  try {
    const safeData = sanitizeForFirestore(updatedRecord);
    await setDoc(doc(db, 'submissions', submissionId), safeData, { merge: true });
  } catch (err) {
    console.warn('Failed to delete files from Firestore:', err);
  }

  return updatedRecord;
}

/**
 * Menghapus seluruh berkas unggahan pada suatu permohonan
 */
export async function removeAllFilesFromSubmission(
  submissionId: string
): Promise<SubmissionRecord | null> {
  const index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === submissionId.toUpperCase());
  if (index === -1) return null;

  const current = cachedSubmissions[index];
  const allIndices = Array.isArray(current.files) ? current.files.map((_, i) => i) : [];
  return removeMarkedFilesFromSubmission(submissionId, allIndices);
}

/**
 * Menghapus banyak permohonan sekaligus (bulk delete / hapus permohonan bulan lalu atau lewat)
 */
export async function deleteMultipleSubmissions(ids: string[]): Promise<boolean> {
  if (!ids || ids.length === 0) return true;
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  const upperIds = new Set(uniqueIds.map(id => id.toUpperCase()));

  markSubmissionIdsDeleted(uniqueIds);
  cachedSubmissions = cachedSubmissions.filter((item) => !upperIds.has(item.id.toUpperCase()));
  saveSubmissions([...cachedSubmissions]);
  if (cachedRawDbSubmissions.length > 0) {
    saveRawDbSubmissions(cachedRawDbSubmissions.filter((item) => !upperIds.has(item.id.toUpperCase())));
  }
  notifySubmissionsListeners();

  // Hapus dari Supabase & Firestore secara paralel dan ter-chunk (aman untuk ratusan data)
  const supabasePromise = isSupabaseConfigured()
    ? deleteSubmissionsBatchFromSupabase(uniqueIds).catch((err) => {
        console.warn('Supabase batch delete warning:', err);
        return false;
      })
    : Promise.resolve(false);

  const firestorePromise = (async () => {
    const chunkSize = 400;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const slice = uniqueIds.slice(i, i + chunkSize);
      try {
        const batch = writeBatch(db);
        slice.forEach((id) => {
          batch.delete(doc(db, 'submissions', id));
        });
        await batch.commit();
      } catch (err) {
        console.warn('Firestore batch delete warning:', err);
      }
    }
  })();

  await Promise.allSettled([supabasePromise, firestorePromise]);
  return true;
}

/**
 * Sinkronisasi / Migrasi seluruh data permohonan & survey yang ada di aplikasi ke Supabase
 */
export async function syncAllDataToSupabase(): Promise<{
  submissionsSynced: number;
  surveysSynced: number;
  failed: number;
}> {
  if (!isSupabaseConfigured()) {
    return { submissionsSynced: 0, surveysSynced: 0, failed: cachedSubmissions.length };
  }
  const result = await upsertSubmissionsBatchToSupabase(cachedSubmissions);
  let surveysSynced = 0;
  for (const survey of cachedSurveys) {
    const ok = await upsertSurveyToSupabase(survey);
    if (ok) surveysSynced++;
  }
  return {
    submissionsSynced: result.synced,
    surveysSynced,
    failed: result.failed
  };
}




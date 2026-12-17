import { 
  collection, 
  doc, 
  getDoc,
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
import { SubmissionRecord, SurveyRecord, ApplicationStatus, UploadedFileInfo, StatusHistoryItem } from '../types';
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
  deleteFilesFromSupabaseStorage,
  upsertSurveyToSupabase,
  fetchSurveysFromSupabase,
  subscribeToSupabaseRealtime
} from './supabaseSync';
import { syncSubmissionBackupToGoogleSheet } from './googleAppsScript';

const SUBMISSIONS_KEY = 'malabbiri_submissions_v3';
const SURVEYS_KEY = 'malabbiri_surveys_v3';
const DELETED_IDS_KEY = 'malabbiri_deleted_ids_v1';
const DELETED_FINGERPRINTS_KEY = 'malabbiri_deleted_fingerprints_v1';
const PENDING_LOCAL_SYNC_KEY = 'malabbiri_pending_sync_ids_v1';
const STATUS_LOCKS_KEY = 'malabbiri_status_locks_v1';
const DELETED_REGISTRY_DOC_ID = 'deleted_registry';
const STATUS_LOCKS_DOC_ID = 'status_locks';

function stableHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`.toUpperCase();
}

export function generateStableSheetSubmissionId(seedParts: Array<string | undefined | null>): string {
  const normalized = seedParts
    .map((p) => (p || '').toString().trim().toLowerCase())
    .join('|');
  const hash = stableHashHex(normalized || String(Date.now()));
  return `GS-${hash.slice(0, 10)}`;
}

export function getSubmissionFingerprint(sub: Partial<SubmissionRecord> | null | undefined): string | null {
  if (!sub) return null;
  const parsedDate = parseDateSafe(sub.submittedAt);
  if (isNaN(parsedDate.getTime())) return null;

  const isoMinute = parsedDate.toISOString().slice(0, 16);
  const serviceTitle = (sub.serviceTitle || '').trim().toLowerCase();
  const applicantName = (sub.applicantName || '').trim().toLowerCase();
  const phoneDigits = (sub.phone || '').replace(/\D/g, '');

  const hasValidName =
    Boolean(applicantName) &&
    applicantName !== '-' &&
    applicantName !== 'pemohon layanan' &&
    !isLooksLikeServiceName(applicantName, serviceTitle);
  const hasValidPhone =
    phoneDigits.length >= 8 &&
    phoneDigits !== '081234567890' &&
    !isTimestampOrDateString(sub.phone);

  if (!hasValidName && !hasValidPhone) {
    return null;
  }

  const identity = hasValidName ? applicantName : phoneDigits;
  return `FP-${stableHashHex(`${isoMinute}|${serviceTitle}|${identity}`)}`;
}

function readLocalStringSet(key: string): Set<string> {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = localStorage.getItem(key);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          return new Set(arr.map((v) => String(v).toUpperCase()).filter(Boolean));
        }
      }
    }
  } catch {
    // ignore
  }
  return new Set<string>();
}

function writeLocalStringSet(key: string, set: Set<string>, limit: number = 4000): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const bounded = Array.from(set).slice(-limit);
      localStorage.setItem(key, JSON.stringify(bounded));
    }
  } catch {
    // ignore
  }
}

function getDeletedSubmissionIds(): Set<string> {
  return readLocalStringSet(DELETED_IDS_KEY);
}

function getDeletedFingerprints(): Set<string> {
  return readLocalStringSet(DELETED_FINGERPRINTS_KEY);
}

function getPendingLocalSyncIds(): Set<string> {
  return readLocalStringSet(PENDING_LOCAL_SYNC_KEY);
}

function markPendingLocalSyncId(id: string): void {
  if (!id) return;
  const set = getPendingLocalSyncIds();
  set.add(id.toUpperCase());
  writeLocalStringSet(PENDING_LOCAL_SYNC_KEY, set, 200);
}

function clearPendingLocalSyncIds(ids: string[]): void {
  if (!ids || ids.length === 0) return;
  const set = getPendingLocalSyncIds();
  let changed = false;
  ids.forEach((id) => {
    if (id && set.delete(id.toUpperCase())) changed = true;
  });
  if (changed) {
    writeLocalStringSet(PENDING_LOCAL_SYNC_KEY, set, 200);
  }
}

function isSubmissionDeleted(
  sub: Partial<SubmissionRecord> | null | undefined,
  deletedIds?: Set<string>,
  deletedFingerprints?: Set<string>
): boolean {
  if (!sub || !sub.id) return false;
  const ids = deletedIds || getDeletedSubmissionIds();
  if (ids.has(sub.id.toUpperCase())) return true;
  const fps = deletedFingerprints || getDeletedFingerprints();
  if (fps.size > 0) {
    const fp = getSubmissionFingerprint(sub);
    if (fp && fps.has(fp.toUpperCase())) return true;
  }
  return false;
}

function filterDeletedSubmissions(list: SubmissionRecord[]): SubmissionRecord[] {
  const deletedIds = getDeletedSubmissionIds();
  const deletedFps = getDeletedFingerprints();
  if (deletedIds.size === 0 && deletedFps.size === 0) return list;
  return list.filter((s) => !isSubmissionDeleted(s, deletedIds, deletedFps));
}

function markSubmissionsDeletedLocally(ids: string[], fingerprints: string[] = []): { ids: string[]; fingerprints: string[] } {
  const idSet = getDeletedSubmissionIds();
  ids.forEach((id) => {
    if (id) idSet.add(id.toUpperCase());
  });
  writeLocalStringSet(DELETED_IDS_KEY, idSet, 4000);

  const fpSet = getDeletedFingerprints();
  fingerprints.forEach((fp) => {
    if (fp) fpSet.add(fp.toUpperCase());
  });
  writeLocalStringSet(DELETED_FINGERPRINTS_KEY, fpSet, 4000);

  clearPendingLocalSyncIds(ids);
  return {
    ids: Array.from(idSet).slice(-4000),
    fingerprints: Array.from(fpSet).slice(-4000)
  };
}

function unmarkSubmissionIdDeleted(id: string): void {
  if (!id) return;
  const set = getDeletedSubmissionIds();
  if (set.delete(id.toUpperCase())) {
    writeLocalStringSet(DELETED_IDS_KEY, set, 4000);
  }
}

let cloudRegistryLoaded = false;
let cloudRegistryPromise: Promise<void> | null = null;

export async function loadDeletedRegistryFromCloud(forceRefresh: boolean = false): Promise<void> {
  if (cloudRegistryLoaded && !forceRefresh) return;
  if (cloudRegistryPromise && !forceRefresh) return cloudRegistryPromise;

  cloudRegistryPromise = (async () => {
    try {
      const snap = await Promise.race([
        getDoc(doc(db, 'app_settings', DELETED_REGISTRY_DOC_ID)),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500))
      ]);
      if (snap && snap.exists()) {
        const data = snap.data() as { ids?: string[]; fingerprints?: string[] };
        const remoteIds = Array.isArray(data?.ids) ? data.ids : [];
        const remoteFps = Array.isArray(data?.fingerprints) ? data.fingerprints : [];
        if (remoteIds.length > 0 || remoteFps.length > 0) {
          markSubmissionsDeletedLocally(remoteIds, remoteFps);
          const beforeLen = cachedSubmissions.length;
          const filtered = filterDeletedSubmissions(cachedSubmissions);
          if (filtered.length !== beforeLen) {
            cachedSubmissions = filtered;
            try {
              localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(filtered));
            } catch {
              // ignore
            }
            notifySubmissionsListeners();
          }
        }
      }
      cloudRegistryLoaded = true;
    } catch {
      // Non-blocking fallback to local tombstones
    } finally {
      cloudRegistryPromise = null;
    }
  })();

  return cloudRegistryPromise;
}

async function persistDeletedRegistryToCloud(newIds: string[], newFingerprints: string[]): Promise<void> {
  try {
    // Merge with latest cloud registry so concurrent devices don't clobber each other
    let mergedIds = getDeletedSubmissionIds();
    let mergedFps = getDeletedFingerprints();
    try {
      const snap = await Promise.race([
        getDoc(doc(db, 'app_settings', DELETED_REGISTRY_DOC_ID)),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500))
      ]);
      if (snap && snap.exists()) {
        const data = snap.data() as { ids?: string[]; fingerprints?: string[] };
        if (Array.isArray(data?.ids)) {
          data.ids.forEach((id) => id && mergedIds.add(String(id).toUpperCase()));
        }
        if (Array.isArray(data?.fingerprints)) {
          data.fingerprints.forEach((fp) => fp && mergedFps.add(String(fp).toUpperCase()));
        }
      }
    } catch {
      // ignore read failure and write local merged set
    }

    newIds.forEach((id) => id && mergedIds.add(id.toUpperCase()));
    newFingerprints.forEach((fp) => fp && mergedFps.add(fp.toUpperCase()));

    const finalIds = Array.from(mergedIds).slice(-4000);
    const finalFps = Array.from(mergedFps).slice(-4000);
    writeLocalStringSet(DELETED_IDS_KEY, new Set(finalIds), 4000);
    writeLocalStringSet(DELETED_FINGERPRINTS_KEY, new Set(finalFps), 4000);

    await Promise.race([
      setDoc(
        doc(db, 'app_settings', DELETED_REGISTRY_DOC_ID),
        {
          ids: finalIds,
          fingerprints: finalFps,
          updatedAt: new Date().toISOString()
        },
        { merge: true }
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 4000))
    ]);
  } catch (err) {
    console.warn('Could not sync deleted registry to cloud:', err);
  }
}

export interface StatusLockEntry {
  status: ApplicationStatus;
  updatedAt: string;
  historyLen: number;
  officerName?: string;
  epaiGrade?: string;
}

const VALID_LOCK_STATUSES = new Set<ApplicationStatus>([
  'VERIFYING',
  'REVIEW',
  'APPROVED',
  'COMPLETED',
  'REVISION_NEEDED',
  'REJECTED'
]);

function readLocalStatusLocks(): Record<string, StatusLockEntry> {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = localStorage.getItem(STATUS_LOCKS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, StatusLockEntry>;
        }
      }
    }
  } catch {
    // ignore
  }
  return {};
}

function writeLocalStatusLocks(locks: Record<string, StatusLockEntry>): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const entries = Object.entries(locks).filter(
        ([k, v]) => Boolean(k) && v && VALID_LOCK_STATUSES.has(v.status)
      );
      if (entries.length > 2500) {
        entries.sort((a, b) => Date.parse(b[1].updatedAt || '0') - Date.parse(a[1].updatedAt || '0'));
        entries.length = 2500;
      }
      const bounded = Object.fromEntries(entries);
      localStorage.setItem(STATUS_LOCKS_KEY, JSON.stringify(bounded));
    }
  } catch {
    // ignore
  }
}

function pickPreferredStatusLock(
  a?: StatusLockEntry,
  b?: StatusLockEntry
): StatusLockEntry | undefined {
  if (!a || !VALID_LOCK_STATUSES.has(a.status)) return b && VALID_LOCK_STATUSES.has(b.status) ? b : undefined;
  if (!b || !VALID_LOCK_STATUSES.has(b.status)) return a;

  const lenA = Number(a.historyLen) || 0;
  const lenB = Number(b.historyLen) || 0;
  if (lenA !== lenB) {
    return lenB > lenA ? b : a;
  }

  const tsA = Date.parse(a.updatedAt || '') || 0;
  const tsB = Date.parse(b.updatedAt || '') || 0;
  if (tsA !== tsB) {
    return tsB > tsA ? b : a;
  }

  return getStatusLifecycleRank(b.status) >= getStatusLifecycleRank(a.status) ? b : a;
}

function recordStatusLocksLocally(
  submissions: SubmissionRecord[]
): Record<string, StatusLockEntry> {
  if (!submissions || submissions.length === 0) return {};
  const locks = readLocalStatusLocks();
  const changedEntries: Record<string, StatusLockEntry> = {};

  for (const sub of submissions) {
    if (!sub?.id) continue;
    const resolved = enforceSubmissionStatusIntegrity(sub, locks);
    if (!VALID_LOCK_STATUSES.has(resolved.status)) continue;

    const candidate: StatusLockEntry = {
      status: resolved.status,
      updatedAt: new Date(getLatestStatusTimestamp(resolved) || Date.now()).toISOString(),
      historyLen: Array.isArray(resolved.statusHistory) ? resolved.statusHistory.length : 1,
      officerName:
        resolved.statusHistory?.[resolved.statusHistory.length - 1]?.officerName || undefined,
      ...(resolved.epaiGrade ? { epaiGrade: resolved.epaiGrade } : {})
    };

    const keysToLock = [resolved.id.toUpperCase()];
    const fp = getSubmissionFingerprint(resolved);
    if (fp) {
      keysToLock.push(fp.toUpperCase());
    }

    for (const key of keysToLock) {
      const existing = locks[key];
      const preferred = pickPreferredStatusLock(existing, candidate);
      if (
        preferred &&
        (!existing ||
          preferred.status !== existing.status ||
          preferred.historyLen !== existing.historyLen ||
          preferred.updatedAt !== existing.updatedAt ||
          preferred.epaiGrade !== existing.epaiGrade)
      ) {
        locks[key] = preferred;
        changedEntries[key] = preferred;
      }
    }
  }

  if (Object.keys(changedEntries).length > 0) {
    writeLocalStatusLocks(locks);
  }
  return changedEntries;
}

function enforceSubmissionStatusIntegrity(
  sub: SubmissionRecord,
  locks?: Record<string, StatusLockEntry>
): SubmissionRecord {
  const history: StatusHistoryItem[] = Array.isArray(sub.statusHistory)
    ? [...sub.statusHistory]
    : [];

  let status: ApplicationStatus = sub.status || 'SUBMITTED';
  let epaiGrade = sub.epaiGrade;
  let changed = false;

  // 1. Jika status tercatat SUBMITTED namun riwayat status sudah memiliki status terproses, pulihkan status terakhir yang terproses
  if (status === 'SUBMITTED' && history.length > 0) {
    let bestHistEntry: StatusHistoryItem | null = null;
    let bestHistTs = -1;
    for (const item of history) {
      if (item && VALID_LOCK_STATUSES.has(item.status)) {
        const ts = item.timestamp ? parseDateSafe(item.timestamp).getTime() : 0;
        if (ts >= bestHistTs) {
          bestHistTs = ts;
          bestHistEntry = item;
        }
      }
    }
    if (bestHistEntry) {
      status = bestHistEntry.status;
      changed = true;
    }
  }

  // 1B. Jika laporan sudah memiliki predikat nilai e-PAI (misal: Baik / Baik Sekali), status tidak boleh tetap SUBMITTED (Baru)
  if (status === 'SUBMITTED' && epaiGrade && epaiGrade.trim()) {
    status = 'APPROVED';
    changed = true;
    if (!history.some((h) => h?.status === 'APPROVED')) {
      history.push({
        status: 'APPROVED',
        timestamp: sub.submittedAt || new Date().toISOString(),
        note: `Laporan telah dinilai (${epaiGrade}) & disetujui`,
        officerName: 'Sistem Pengunci Status MALA\'BIRI'
      });
    }
  }

  // 2. Periksa Status Lock Registry (lokal & cloud, berdasarkan ID maupun sidik jari) agar status yang sudah ditetapkan tidak pernah mundur menjadi SUBMITTED
  const lockMap = locks || readLocalStatusLocks();
  const fp = getSubmissionFingerprint(sub);
  const lockById = sub.id ? lockMap[sub.id.toUpperCase()] : undefined;
  const lockByFp = fp ? lockMap[fp.toUpperCase()] : undefined;
  const lock = pickPreferredStatusLock(lockById, lockByFp);

  if (lock && VALID_LOCK_STATUSES.has(lock.status)) {
    const subHistLen = history.length;
    const subLastTs = getLatestStatusTimestamp({ ...sub, statusHistory: history });
    const lockTs = Date.parse(lock.updatedAt || '') || 0;

    const shouldApplyLock =
      status === 'SUBMITTED' ||
      (status !== lock.status &&
        (lock.historyLen > subHistLen ||
          (lock.historyLen === subHistLen && lockTs > subLastTs) ||
          (lock.historyLen === subHistLen && getStatusLifecycleRank(lock.status) > getStatusLifecycleRank(status))));

    if (shouldApplyLock) {
      status = lock.status;
      changed = true;
      const alreadyHasLockStatus = history.some((h) => h?.status === lock.status);
      if (!alreadyHasLockStatus) {
        history.push({
          status: lock.status,
          timestamp: lock.updatedAt || new Date().toISOString(),
          note: `Status ditetapkan (${lock.status})`,
          officerName: lock.officerName || 'Petugas Bimas Islam'
        });
      }
    }
    if (!epaiGrade && lock.epaiGrade) {
      epaiGrade = lock.epaiGrade;
      changed = true;
    }
  }

  if (!changed) return sub;
  return {
    ...sub,
    status,
    statusHistory: history,
    ...(epaiGrade ? { epaiGrade } : {})
  };
}

export function applyStatusLocksToList(
  list: SubmissionRecord[],
  locksOverride?: Record<string, StatusLockEntry>
): SubmissionRecord[] {
  const locks = locksOverride || readLocalStatusLocks();
  return list.map((s) => enforceSubmissionStatusIntegrity(s, locks));
}

let cloudStatusLocksLoaded = false;
let cloudStatusLocksPromise: Promise<Record<string, StatusLockEntry>> | null = null;

export async function loadStatusLocksFromCloud(
  forceRefresh: boolean = false
): Promise<Record<string, StatusLockEntry>> {
  if (cloudStatusLocksLoaded && !forceRefresh) return readLocalStatusLocks();
  if (cloudStatusLocksPromise && !forceRefresh) return cloudStatusLocksPromise;

  cloudStatusLocksPromise = (async () => {
    const merged = readLocalStatusLocks();
    try {
      const snap = await Promise.race([
        getDoc(doc(db, 'app_settings', STATUS_LOCKS_DOC_ID)),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))
      ]);
      if (snap !== null) {
        cloudStatusLocksLoaded = true;
        if (snap.exists()) {
          const data = snap.data() as { locks?: Record<string, StatusLockEntry> };
          const remoteLocks = data?.locks;
          if (remoteLocks && typeof remoteLocks === 'object') {
            let updated = false;
            for (const [rawKey, entry] of Object.entries(remoteLocks)) {
              if (!rawKey || !entry || !VALID_LOCK_STATUSES.has(entry.status)) continue;
              const key = rawKey.toUpperCase();
              const preferred = pickPreferredStatusLock(merged[key], entry);
              if (preferred) {
                merged[key] = preferred;
                updated = true;
              }
            }
            if (updated) {
              writeLocalStatusLocks(merged);
              const updatedCache = applyStatusLocksToList(cachedSubmissions, merged);
              const hasDiff = updatedCache.some((s, idx) => s !== cachedSubmissions[idx]);
              if (hasDiff) {
                cachedSubmissions = updatedCache;
                try {
                  localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(updatedCache));
                } catch {
                  // ignore
                }
                notifySubmissionsListeners();
              }
            }
          }
        }
      }
    } catch {
      // Non-blocking fallback to local status locks
    } finally {
      cloudStatusLocksPromise = null;
    }
    return merged;
  })();

  return cloudStatusLocksPromise;
}

async function persistStatusLocksToCloud(
  newEntries: Record<string, StatusLockEntry>
): Promise<void> {
  if (!newEntries || Object.keys(newEntries).length === 0) return;
  try {
    const merged = readLocalStatusLocks();
    try {
      const snap = await Promise.race([
        getDoc(doc(db, 'app_settings', STATUS_LOCKS_DOC_ID)),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000))
      ]);
      if (snap && snap.exists()) {
        const data = snap.data() as { locks?: Record<string, StatusLockEntry> };
        if (data?.locks && typeof data.locks === 'object') {
          for (const [rawKey, entry] of Object.entries(data.locks)) {
            if (!rawKey || !entry || !VALID_LOCK_STATUSES.has(entry.status)) continue;
            const key = rawKey.toUpperCase();
            const preferred = pickPreferredStatusLock(merged[key], entry);
            if (preferred) merged[key] = preferred;
          }
        }
      }
    } catch {
      // ignore read error and use local merged
    }

    for (const [rawKey, entry] of Object.entries(newEntries)) {
      if (!rawKey || !entry || !VALID_LOCK_STATUSES.has(entry.status)) continue;
      const key = rawKey.toUpperCase();
      const preferred = pickPreferredStatusLock(merged[key], entry);
      if (preferred) merged[key] = preferred;
    }

    const entriesList = Object.entries(merged).filter(
      ([k, v]) => Boolean(k) && v && VALID_LOCK_STATUSES.has(v.status)
    );
    if (entriesList.length > 2500) {
      entriesList.sort((a, b) => Date.parse(b[1].updatedAt || '0') - Date.parse(a[1].updatedAt || '0'));
      entriesList.length = 2500;
    }
    const finalLocks = Object.fromEntries(entriesList);
    writeLocalStatusLocks(finalLocks);

    await Promise.race([
      setDoc(
        doc(db, 'app_settings', STATUS_LOCKS_DOC_ID),
        sanitizeForFirestore({
          locks: finalLocks,
          updatedAt: new Date().toISOString()
        }),
        { merge: true }
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 8000))
    ]);
  } catch (err) {
    console.warn('Could not sync status locks to cloud:', err);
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
        cachedSubmissions = applyStatusLocksToList(
          filterDeletedSubmissions(parsed.map(repairSubmissionFields))
        );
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
      cachedRawDbSubmissions = applyStatusLocksToList(
        filterDeletedSubmissions(JSON.parse(rawDb))
      );
    }
  }
} catch (err) {
  console.warn('Local storage init error:', err);
}

export function getStoredRawDbSubmissions(): SubmissionRecord[] {
  return filterDeletedSubmissions([...cachedRawDbSubmissions]);
}

export function saveRawDbSubmissions(list: SubmissionRecord[]): void {
  const cleanList = filterDeletedSubmissions(list || []);
  cachedRawDbSubmissions = cleanList;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const lightList = cleanList.slice(0, 1500).map(s => ({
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
      let totalDataUrlChars = 0;
      sanitized[key] = value.map((file) => {
        const copy = { ...file };
        const hasCloudBackup = Boolean(copy.supabaseStorageUrl || copy.googleDriveViewUrl || copy.cloudStorageUrl || copy.fileChunkId);
        // Strip dataUrl > 250KB, or strip if already backed up in cloud/chunks, or if cumulative files exceed 350KB (keep well under Firestore 1MB doc limit)
        if (copy.dataUrl) {
          if (copy.dataUrl.length > 250000 || (hasCloudBackup && copy.dataUrl.length > 50000) || totalDataUrlChars + copy.dataUrl.length > 350000) {
            delete copy.dataUrl;
          } else {
            totalDataUrlChars += copy.dataUrl.length;
          }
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

function getStatusLifecycleRank(status?: ApplicationStatus): number {
  switch (status) {
    case 'COMPLETED': return 6;
    case 'APPROVED': return 5;
    case 'REJECTED': return 5;
    case 'REVIEW': return 4;
    case 'REVISION_NEEDED': return 3;
    case 'VERIFYING': return 2;
    case 'SUBMITTED':
    default:
      return 1;
  }
}

function getLatestStatusTimestamp(sub: Partial<SubmissionRecord>): number {
  if (Array.isArray(sub.statusHistory) && sub.statusHistory.length > 0) {
    let maxTs = 0;
    for (const h of sub.statusHistory) {
      const t = h?.timestamp ? parseDateSafe(h.timestamp).getTime() : 0;
      if (t > maxTs) maxTs = t;
    }
    if (maxTs > 0) return maxTs;
  }
  return sub.submittedAt ? parseDateSafe(sub.submittedAt).getTime() : 0;
}

function mergeStatusHistories(
  a: StatusHistoryItem[] = [],
  b: StatusHistoryItem[] = []
): StatusHistoryItem[] {
  const combined = [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])];
  const seen = new Set<string>();
  const unique: StatusHistoryItem[] = [];
  for (const item of combined) {
    if (!item || !item.status) continue;
    const key = `${item.status}|${item.timestamp || ''}|${item.note || ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(item);
    }
  }
  unique.sort((x, y) => {
    const tx = x.timestamp ? parseDateSafe(x.timestamp).getTime() : 0;
    const ty = y.timestamp ? parseDateSafe(y.timestamp).getTime() : 0;
    return tx - ty;
  });
  return unique;
}

function resolveMergedSubmission(
  rawExisting: SubmissionRecord,
  rawIncoming: SubmissionRecord,
  locks?: Record<string, StatusLockEntry>
): SubmissionRecord {
  const lockMap = locks || readLocalStatusLocks();
  const existing = enforceSubmissionStatusIntegrity(repairSubmissionFields(rawExisting), lockMap);
  const incoming = enforceSubmissionStatusIntegrity(repairSubmissionFields(rawIncoming), lockMap);

  const existingHistoryLen = Array.isArray(existing.statusHistory) ? existing.statusHistory.length : 0;
  const incomingHistoryLen = Array.isArray(incoming.statusHistory) ? incoming.statusHistory.length : 0;
  const existingLastTs = getLatestStatusTimestamp(existing);
  const incomingLastTs = getLatestStatusTimestamp(incoming);
  const existingRank = getStatusLifecycleRank(existing.status);
  const incomingRank = getStatusLifecycleRank(incoming.status);

  let preferIncomingStatus: boolean;
  if (incoming.status === 'SUBMITTED' && existingRank > 1) {
    // Status yang sudah diproses (Verifikasi/Disetujui/Terbit/Revisi/Ditolak) TIDAK PERNAH kembali menjadi Baru (SUBMITTED)
    preferIncomingStatus = false;
  } else if (existing.status === 'SUBMITTED' && incomingRank > 1) {
    preferIncomingStatus = true;
  } else if (existingRank >= 5 && incomingRank < 5 && incomingLastTs <= existingLastTs) {
    // Status final/disetujui tidak turun kembali kecuali terdapat timestamp aksi yang lebih baru
    preferIncomingStatus = false;
  } else if (incomingRank >= 5 && existingRank < 5 && existingLastTs <= incomingLastTs) {
    preferIncomingStatus = true;
  } else if (incomingHistoryLen !== existingHistoryLen) {
    preferIncomingStatus = incomingHistoryLen > existingHistoryLen;
  } else if (incomingLastTs !== existingLastTs) {
    preferIncomingStatus = incomingLastTs > existingLastTs;
  } else {
    preferIncomingStatus = incomingRank >= existingRank;
  }

  const chosen = preferIncomingStatus ? incoming : existing;
  const other = preferIncomingStatus ? existing : incoming;

  const isNameValid = (n?: string, svc?: string) =>
    Boolean(n && n !== '-' && n !== 'Pemohon Layanan' && !isLooksLikeServiceName(n, svc));
  const isPhoneValid = (p?: string) =>
    Boolean(p && p !== '-' && p !== '081234567890' && !isTimestampOrDateString(p) && /\d{6,}/.test(p.replace(/\D/g, '')));

  const resolvedName = isNameValid(chosen.applicantName, chosen.serviceTitle)
    ? chosen.applicantName
    : (isNameValid(other.applicantName, other.serviceTitle) ? other.applicantName : chosen.applicantName);
  const resolvedPhone = isPhoneValid(chosen.phone)
    ? chosen.phone
    : (isPhoneValid(other.phone) ? other.phone : chosen.phone);

  const mergedRecord = repairSubmissionFields({
    ...other,
    ...chosen,
    id: existing.id || chosen.id,
    verificationCode: existing.verificationCode || incoming.verificationCode,
    applicantName: resolvedName || existing.applicantName,
    phone: resolvedPhone || existing.phone,
    district: chosen.district || other.district,
    institutionName: chosen.institutionName || other.institutionName,
    address: (chosen.address && chosen.address !== 'Kabupaten Gowa') ? chosen.address : (other.address || chosen.address),
    formData:
      chosen.formData && Object.keys(chosen.formData).length > 0
        ? { ...(other.formData || {}), ...chosen.formData }
        : (other.formData || {}),
    checklistConfirmed:
      Array.isArray(chosen.checklistConfirmed) && chosen.checklistConfirmed.length > 0
        ? chosen.checklistConfirmed
        : other.checklistConfirmed,
    files: mergeFileLists(incoming.files, existing.files),
    status: chosen.status,
    statusHistory: mergeStatusHistories(other.statusHistory, chosen.statusHistory),
    epaiGrade: chosen.epaiGrade || other.epaiGrade,
    officerNotes: chosen.officerNotes || other.officerNotes
  });

  return enforceSubmissionStatusIntegrity(mergedRecord, lockMap);
}

function mergeSubmissionLists(baseList: SubmissionRecord[], incomingList: SubmissionRecord[]): SubmissionRecord[] {
  const mergedMap = new Map<string, SubmissionRecord>();
  const deletedIds = getDeletedSubmissionIds();
  const deletedFps = getDeletedFingerprints();
  const locks = readLocalStatusLocks();

  baseList.forEach((item) => {
    if (!item?.id || isSubmissionDeleted(item, deletedIds, deletedFps)) return;
    mergedMap.set(
      item.id.toUpperCase(),
      enforceSubmissionStatusIntegrity(repairSubmissionFields(item), locks)
    );
  });

  incomingList.forEach((rawIncoming) => {
    if (!rawIncoming?.id || isSubmissionDeleted(rawIncoming, deletedIds, deletedFps)) return;
    const incoming = enforceSubmissionStatusIntegrity(repairSubmissionFields(rawIncoming), locks);
    const key = incoming.id.toUpperCase();
    const existing = mergedMap.get(key);

    if (!existing) {
      mergedMap.set(key, incoming);
      return;
    }

    mergedMap.set(key, resolveMergedSubmission(existing, incoming, locks));
  });

  const combined = Array.from(mergedMap.values());
  combined.sort((a, b) => parseDateSafe(b.submittedAt).getTime() - parseDateSafe(a.submittedAt).getTime());
  return combined;
}

function persistLightLocalCache(combinedList: SubmissionRecord[]) {
  const locks = readLocalStatusLocks();
  const cleanCombined = applyStatusLocksToList(filterDeletedSubmissions(combinedList), locks);
  recordStatusLocksLocally(cleanCombined);
  cachedSubmissions = cleanCombined;
  try {
    const lightCombined = cleanCombined.map((sub) => ({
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
        const filteredSupa = filterDeletedSubmissions(supaList);
        const locks = readLocalStatusLocks();
        const existingMap = new Map(
          filterDeletedSubmissions(cachedSubmissions).map((s) => [s.id.toUpperCase(), s])
        );
        const healedSupa: SubmissionRecord[] = [];
        const protectedSupa = filteredSupa.map((remoteSub) => {
          const localMatch = existingMap.get(remoteSub.id.toUpperCase());
          const merged = localMatch
            ? resolveMergedSubmission(localMatch, remoteSub, locks)
            : enforceSubmissionStatusIntegrity(repairSubmissionFields(remoteSub), locks);
          if (remoteSub.status === 'SUBMITTED' && merged.status !== 'SUBMITTED') {
            healedSupa.push(merged);
          }
          return merged;
        });

        const pendingIds = getPendingLocalSyncIds();
        const protectedIds = new Set(protectedSupa.map((s) => s.id.toUpperCase()));
        const retainedLocal = cachedSubmissions.filter(
          (s) => s?.id && pendingIds.has(s.id.toUpperCase()) && !protectedIds.has(s.id.toUpperCase())
        );
        const combined = mergeSubmissionLists(retainedLocal, protectedSupa);
        persistLightLocalCache(combined);

        if (healedSupa.length > 0) {
          upsertSubmissionsBatchToSupabase(healedSupa.slice(0, 20)).catch(() => {});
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

  // Muat daftar ID/sidik jari yang dihapus & pengunci status (status_locks) dari Cloud agar status tidak pernah mundur ke BARU
  loadDeletedRegistryFromCloud().catch(() => {});
  loadStatusLocksFromCloud().catch(() => {});

  // Muat konfigurasi Supabase dari Cloud & sinkronkan bila aktif
  loadSupabaseConfigFromCloud().then(async (cfg) => {
    if (cfg && cfg.enabled) {
      await Promise.allSettled([
        loadDeletedRegistryFromCloud(),
        loadStatusLocksFromCloud()
      ]);
      bindSupabaseRealtimeChannel();
      fetchSubmissionsFromSupabase().then((supaList) => {
        if (supaList.length > 0) {
          const filteredSupa = filterDeletedSubmissions(supaList);
          const combined = mergeSubmissionLists(filterDeletedSubmissions(cachedSubmissions), filteredSupa);
          persistLightLocalCache(combined);
        }
      }).catch(() => {});
    }
  }).catch(() => {});

  onSupabaseConfigChange((cfg) => {
    if (cfg && cfg.enabled) {
      bindSupabaseRealtimeChannel();
      loadStatusLocksFromCloud().catch(() => {}).finally(() => {
        fetchSubmissionsFromSupabase().then((supaList) => {
          if (supaList.length > 0) {
            const filteredSupa = filterDeletedSubmissions(supaList);
            const combined = mergeSubmissionLists(filterDeletedSubmissions(cachedSubmissions), filteredSupa);
            persistLightLocalCache(combined);
          }
        }).catch(() => {});
      });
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
            const deletedFps = getDeletedFingerprints();
            const locks = readLocalStatusLocks();
            const remoteList: SubmissionRecord[] = [];
            snapshot.forEach((d) => {
              const item = d.data() as SubmissionRecord;
              if (item?.id && !isSubmissionDeleted(item, deletedIds, deletedFps)) {
                remoteList.push(item);
              }
            });

            // Gabungkan status & file secara non-regresif agar status yang sudah ditetapkan TIDAK pernah mundur menjadi SUBMITTED
            const existingMap = new Map(cachedSubmissions.map((s) => [s.id.toUpperCase(), s]));
            const mergedList: SubmissionRecord[] = remoteList.map((remoteSub) => {
              const repairedRemote = enforceSubmissionStatusIntegrity(repairSubmissionFields(remoteSub), locks);
              const localSub = existingMap.get(remoteSub.id.toUpperCase());
              if (!localSub) return repairedRemote;
              return resolveMergedSubmission(localSub, repairedRemote, locks);
            });

            // HANYA pertahankan/kirim ulang permohonan yang benar-benar masih menunggu sinkronisasi (pendingLocalSyncIds)
            const remoteIds = new Set(remoteList.map((s) => s.id.toUpperCase()));
            const pendingIds = getPendingLocalSyncIds();
            const localUnsynced = cachedSubmissions
              .filter(
                (s) =>
                  s &&
                  s.id &&
                  !remoteIds.has(s.id.toUpperCase()) &&
                  pendingIds.has(s.id.toUpperCase()) &&
                  !isSubmissionDeleted(s, deletedIds, deletedFps)
              )
              .map((s) => enforceSubmissionStatusIntegrity(repairSubmissionFields(s), locks));

            localUnsynced.slice(0, 5).forEach((unsyncedSub) => {
              try {
                const safeData = sanitizeForFirestore(unsyncedSub);
                setDoc(doc(db, 'submissions', unsyncedSub.id), safeData, { merge: true }).catch(() => {});
              } catch (e) {}
            });

            const combinedList = mergeSubmissionLists(localUnsynced, mergedList);

            persistLightLocalCache(combinedList);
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
    await Promise.allSettled([
      loadDeletedRegistryFromCloud(includeFirestore),
      loadStatusLocksFromCloud(includeFirestore),
      !isSupabaseConfigured()
        ? Promise.race([
            loadSupabaseConfigFromCloud(),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500))
          ]).catch(() => null)
        : Promise.resolve(null)
    ]);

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

    const deletedIds = getDeletedSubmissionIds();
    const deletedFps = getDeletedFingerprints();
    const locks = readLocalStatusLocks();
    const filteredFirestore = firestoreList.filter((s) => s?.id && !isSubmissionDeleted(s, deletedIds, deletedFps));
    const filteredSupabase = supabaseList.filter((s) => s?.id && !isSubmissionDeleted(s, deletedIds, deletedFps));

    if (firestoreList.length > 0 || supabaseList.length > 0) {
      const mergedRemote = mergeSubmissionLists(filteredFirestore, filteredSupabase);
      const remoteIdSet = new Set(mergedRemote.map((s) => s.id.toUpperCase()));
      const pendingIds = getPendingLocalSyncIds();
      // Pertahankan seluruh item lokal yang cocok ID-nya dengan remote agar status lokal yang baru diubah/terkunci tidak kalah oleh data server yang tertinggal
      const retainedLocal = cachedSubmissions.filter(
        (s) =>
          s?.id &&
          !isSubmissionDeleted(s, deletedIds, deletedFps) &&
          (remoteIdSet.has(s.id.toUpperCase()) || pendingIds.has(s.id.toUpperCase()))
      );
      const finalMerged = applyStatusLocksToList(mergeSubmissionLists(retainedLocal, mergedRemote), locks);
      persistLightLocalCache(finalMerged);

      // Pulihkan otomatis ke Supabase & Firestore secara dua arah bila salah satu tertinggal statusnya
      if (supabaseReady) {
        const supabaseMap = new Map(filteredSupabase.map((s) => [s.id.toUpperCase(), s]));
        const needSupaHeal = finalMerged.filter((s) => {
          const remoteSupa = supabaseMap.get(s.id.toUpperCase());
          return (
            (remoteSupa && remoteSupa.status === 'SUBMITTED' && s.status !== 'SUBMITTED') ||
            (remoteSupa && !remoteSupa.epaiGrade && Boolean(s.epaiGrade)) ||
            (!remoteSupa && s.status !== 'SUBMITTED')
          );
        });
        if (needSupaHeal.length > 0) {
          upsertSubmissionsBatchToSupabase(needSupaHeal.slice(0, 50)).catch(() => {});
        }
      }

      if (shouldQueryFirestore) {
        const firestoreMap = new Map(filteredFirestore.map((s) => [s.id.toUpperCase(), s]));
        const needFirestoreHeal = finalMerged.filter((s) => {
          const remoteFs = firestoreMap.get(s.id.toUpperCase());
          return (
            (remoteFs && remoteFs.status === 'SUBMITTED' && s.status !== 'SUBMITTED') ||
            (remoteFs && !remoteFs.epaiGrade && Boolean(s.epaiGrade))
          );
        });
        needFirestoreHeal.slice(0, 20).forEach((s) => {
          try {
            setDoc(doc(db, 'submissions', s.id), sanitizeForFirestore(s), { merge: true }).catch(() => {});
          } catch {
            // ignore
          }
        });
      }

      const newLockEntries = recordStatusLocksLocally(finalMerged);
      if (Object.keys(newLockEntries).length > 0) {
        persistStatusLocksToCloud(newLockEntries).catch(() => {});
      }

      return finalMerged;
    }
  } catch (err) {
    console.warn('Direct cloud fetch notice:', err);
  }
  const fallbackList = applyStatusLocksToList(filterDeletedSubmissions([...cachedSubmissions]));
  if (fallbackList.length !== cachedSubmissions.length || fallbackList.some((s, i) => s !== cachedSubmissions[i])) {
    persistLightLocalCache(fallbackList);
  }
  return fallbackList;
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
  markPendingLocalSyncId(id);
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
  const [supabaseSaved, firestoreResult] = await Promise.all([
    supabasePromise,
    raceTimeout(firestoreWritePromise, supabaseEnabled ? 4000 : 6000, 'timeout' as const)
  ]);

  if (supabaseSaved || firestoreResult === 'ok') {
    clearPendingLocalSyncIds([id]);
  }

  if (supabaseEnabled && !supabaseSaved) {
    // Pastikan tetap mencoba ulang sinkronisasi Supabase di latar belakang jika timeout sementara
    upsertSubmissionToSupabase(submission).catch(() => {});
  }

  return submission;
}

/**
 * Memperbarui data & tautan berkas permohonan ke Cloud (Supabase + Firestore)
 * tanpa menimpa status yang sudah diproses petugas.
 */
export async function syncSubmissionRecordToCloud(submission: SubmissionRecord): Promise<void> {
  if (isSubmissionDeleted(submission)) return;
  const locks = readLocalStatusLocks();
  const index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === submission.id.toUpperCase());
  const resolved = index >= 0
    ? resolveMergedSubmission(cachedSubmissions[index], submission, locks)
    : enforceSubmissionStatusIntegrity(repairSubmissionFields(submission), locks);

  if (index >= 0) {
    cachedSubmissions[index] = resolved;
  } else {
    cachedSubmissions = [resolved, ...cachedSubmissions];
  }
  saveSubmissions([...cachedSubmissions]);

  const safeData = sanitizeForFirestore(resolved);
  await Promise.allSettled([
    isSupabaseConfigured() ? upsertSubmissionToSupabase(resolved) : Promise.resolve(false),
    setDoc(doc(db, 'submissions', resolved.id), safeData, { merge: true })
  ]);

  // Sinkronkan juga pembaruan tautan berkas/status ke Google Sheets kantor tanpa memblokir UI
  syncSubmissionBackupToGoogleSheet(resolved).catch(() => {});
}

export async function deleteSubmission(id: string): Promise<boolean> {
  const upperId = id.toUpperCase();
  const target = cachedSubmissions.find((item) => item.id.toUpperCase() === upperId);
  const fp = target ? getSubmissionFingerprint(target) : null;
  const fingerprints = fp ? [fp] : [];
  const storagePaths = (target?.files || [])
    .map((f) => f.supabaseStoragePath)
    .filter((p): p is string => Boolean(p));

  markSubmissionsDeletedLocally([id], fingerprints);
  cachedSubmissions = cachedSubmissions.filter((item) => item.id.toUpperCase() !== upperId);
  saveSubmissions([...cachedSubmissions]);
  if (cachedRawDbSubmissions.length > 0) {
    saveRawDbSubmissions(cachedRawDbSubmissions.filter((item) => item.id.toUpperCase() !== upperId));
  }

  if (!isSupabaseConfigured()) {
    await Promise.race([
      loadSupabaseConfigFromCloud(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000))
    ]).catch(() => null);
  }

  // Delete from Supabase (DB + Storage), Firestore, and persist tombstone to Cloud
  await Promise.allSettled([
    isSupabaseConfigured() ? deleteSubmissionFromSupabase(id) : Promise.resolve(false),
    isSupabaseConfigured() && storagePaths.length > 0 ? deleteFilesFromSupabaseStorage(storagePaths) : Promise.resolve(),
    deleteDoc(doc(db, 'submissions', id)),
    persistDeletedRegistryToCloud([id], fingerprints)
  ]);
  return true;
}

export async function updateSubmissionStatus(
  id: string,
  newStatus: ApplicationStatus,
  note: string,
  officerName: string,
  epaiGrade?: string,
  fallbackRecord?: SubmissionRecord
): Promise<SubmissionRecord | null> {
  let index = cachedSubmissions.findIndex((item) => item.id.toUpperCase() === id.toUpperCase());
  if (index === -1) {
    if (!fallbackRecord) return null;
    const repairedFallback = enforceSubmissionStatusIntegrity(repairSubmissionFields(fallbackRecord));
    cachedSubmissions = [repairedFallback, ...cachedSubmissions];
    index = 0;
  }

  const current = enforceSubmissionStatusIntegrity(cachedSubmissions[index]);

  // Tetapkan status: berkas yang sudah diproses (DISETUJUI/SELESAI/VERIFIKASI/REVISI/DITOLAK) tidak pernah kembali menjadi BARU (SUBMITTED)
  const effectiveStatus: ApplicationStatus =
    current.status !== 'SUBMITTED' && newStatus === 'SUBMITTED'
      ? current.status
      : newStatus;

  const nowIso = new Date().toISOString();
  const historyNote = epaiGrade 
    ? `${note ? note + ' ' : ''}[Penilaian Laporan: ${epaiGrade}]`
    : (note || `Status diperbarui menjadi ${effectiveStatus}`);

  const updatedHistory = [
    ...(Array.isArray(current.statusHistory) ? current.statusHistory : []),
    {
      status: effectiveStatus,
      timestamp: nowIso,
      note: historyNote,
      officerName: officerName || 'Petugas Bimas Islam'
    }
  ];

  const targetId = current.id || id;
  const updatedRecord: SubmissionRecord = {
    ...current,
    id: targetId,
    status: effectiveStatus,
    officerNotes: note,
    statusHistory: updatedHistory,
    ...(epaiGrade ? { epaiGrade } : (current.epaiGrade && epaiGrade === undefined ? { epaiGrade: current.epaiGrade } : {}))
  };

  // 1. Update cache lokal, status lock permanen, raw archive, & tandai pending agar tidak tertimpa realtime selama proses simpan
  markPendingLocalSyncId(targetId);
  cachedSubmissions[index] = updatedRecord;
  const newLocks = recordStatusLocksLocally([updatedRecord]);
  saveSubmissions([...cachedSubmissions]);

  if (cachedRawDbSubmissions.length > 0) {
    const rawIdx = cachedRawDbSubmissions.findIndex((item) => item.id.toUpperCase() === targetId.toUpperCase());
    if (rawIdx >= 0) {
      const nextRaw = [...cachedRawDbSubmissions];
      nextRaw[rawIdx] = {
        ...nextRaw[rawIdx],
        status: effectiveStatus,
        statusHistory: updatedHistory,
        ...(updatedRecord.epaiGrade ? { epaiGrade: updatedRecord.epaiGrade } : {})
      };
      saveRawDbSubmissions(nextRaw);
    }
  }

  // 2. Jalankan sinkronisasi cloud & status lock tanpa membuat tombol petugas macet lama
  if (!isSupabaseConfigured()) {
    await Promise.race([
      loadSupabaseConfigFromCloud(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1200))
    ]).catch(() => null);
  }

  const supabaseEnabled = isSupabaseConfigured();
  const safeData = sanitizeForFirestore(updatedRecord);
  const raceTimeout = <T,>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
    Promise.race([promise, new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

  const supabaseFullPromise = supabaseEnabled
    ? upsertSubmissionToSupabase(updatedRecord).catch(() => false)
    : Promise.resolve(false);

  const firestoreFullPromise = setDoc(doc(db, 'submissions', targetId), safeData, { merge: true })
    .then(() => 'ok' as const)
    .catch((err) => {
      console.error('Failed to update submission in Firestore:', err);
      try {
        handleFirestoreError(err, OperationType.UPDATE, `submissions/${targetId}`);
      } catch {
        // error logged
      }
      return 'error' as const;
    });

  // Cloud status lock tetap dijalankan di latar belakang karena lock lokal sudah aktif
  persistStatusLocksToCloud(newLocks).catch(() => {});

  // Selesaikan pending sync di latar belakang bila cloud butuh waktu lebih lama dari batas tunggu UI
  Promise.all([supabaseFullPromise, firestoreFullPromise])
    .then(([sbOk, fsRes]) => {
      if (fsRes === 'ok' && (!supabaseEnabled || sbOk)) {
        clearPendingLocalSyncIds([targetId]);
      } else if (supabaseEnabled && !sbOk) {
        upsertSubmissionToSupabase(updatedRecord)
          .then((retryOk) => {
            if (retryOk && fsRes === 'ok') clearPendingLocalSyncIds([targetId]);
          })
          .catch(() => {});
      }
    })
    .catch(() => {});

  // Tunggu maksimal 2.5 detik untuk respons cepat UI sebelum melanjutkan
  await Promise.all([
    raceTimeout(supabaseFullPromise, 2500, false),
    raceTimeout(firestoreFullPromise, 2500, 'timeout' as const)
  ]);

  // Backup perubahan status, nilai EPAI, & catatan petugas ke Google Sheets kantor secara otomatis
  syncSubmissionBackupToGoogleSheet(updatedRecord, note).catch(() => {});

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

  const current = enforceSubmissionStatusIntegrity(cachedSubmissions[index]);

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

  const nextStatus: ApplicationStatus =
    current.status === 'APPROVED' || current.status === 'COMPLETED' || current.status === 'REJECTED'
      ? current.status
      : 'VERIFYING';

  const revisionNoteText = applicantNote?.trim()
    ? `Pemohon telah mengunggah perbaikan berkas: "${applicantNote.trim()}". Berkas siap diverifikasi ulang.`
    : 'Pemohon telah mengunggah perbaikan berkas yang diminta. Berkas siap diverifikasi ulang.';

  const updatedHistory = [
    ...current.statusHistory,
    {
      status: nextStatus,
      timestamp: new Date().toISOString(),
      note: revisionNoteText,
      officerName: 'Pemohon (Unggah Perbaikan)'
    }
  ];

  const updatedRecord: SubmissionRecord = {
    ...current,
    files: updatedFiles,
    status: nextStatus,
    statusHistory: updatedHistory
  };

  // 2. Update local cache, status lock & localStorage
  markPendingLocalSyncId(updatedRecord.id);
  cachedSubmissions[index] = updatedRecord;
  const newLocks = recordStatusLocksLocally([updatedRecord]);
  saveSubmissions([...cachedSubmissions]);

  // 3. Persist to Supabase & Firestore cloud (dengan batas waktu aman agar tidak macet)
  const safeData = sanitizeForFirestore(updatedRecord);
  const supabaseEnabled = isSupabaseConfigured();
  const raceTimeout = <T,>(promise: Promise<T>, ms: number, timeoutVal: T): Promise<T> =>
    Promise.race([
      promise,
      new Promise<T>((resolve) => setTimeout(() => resolve(timeoutVal), ms))
    ]);

  const [supabaseSaved] = await Promise.all([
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
    ),
    persistStatusLocksToCloud(newLocks)
  ]);

  if (!supabaseEnabled || supabaseSaved) {
    clearPendingLocalSyncIds([updatedRecord.id]);
  }

  // Perbarui tautan berkas revisi & status Verifikasi pada baris Google Sheets yang sama
  syncSubmissionBackupToGoogleSheet(updatedRecord, revisionNoteText).catch(() => {});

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
function getLocalDateKey(isoOrDate?: string): string {
  const d = parseDateSafe(isoOrDate);
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getAdjacentDateKeys(isoOrDate?: string): string[] {
  const d = parseDateSafe(isoOrDate);
  if (isNaN(d.getTime())) return [];
  return [-1, 0, 1].map((offset) => {
    const shifted = new Date(d.getTime() + offset * 86400000);
    return `${shifted.getFullYear()}-${String(shifted.getMonth() + 1).padStart(2, '0')}-${String(shifted.getDate()).padStart(2, '0')}`;
  });
}

export function extractDriveFileIdFromUrl(url?: string): string | null {
  if (!url) return null;
  const match =
    url.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/) ||
    url.match(/[?&]id=([a-zA-Z0-9_-]{10,})/);
  return match ? match[1] : null;
}

export async function importOrSyncSubmissions(
  incomingSubmissions: SubmissionRecord[]
): Promise<{ added: number; updated: number; total: number }> {
  if (!incomingSubmissions || incomingSubmissions.length === 0) {
    return { added: 0, updated: 0, total: cachedSubmissions.length };
  }

  await Promise.allSettled([
    loadDeletedRegistryFromCloud(),
    loadStatusLocksFromCloud()
  ]);
  const deletedIds = getDeletedSubmissionIds();
  const deletedFps = getDeletedFingerprints();
  const locks = readLocalStatusLocks();
  let added = 0;
  let updated = 0;
  const currentMap = new Map<string, SubmissionRecord>();
  const currentFingerprintToKey = new Map<string, string>();
  const currentNameDateToKey = new Map<string, string>();
  const currentPhoneDateToKey = new Map<string, string>();
  const currentDriveUrlToKey = new Map<string, string>();
  const currentDriveIdToKey = new Map<string, string>();

  const registerKeysForRecord = (s: SubmissionRecord, key: string) => {
    const fp = getSubmissionFingerprint(s);
    if (fp) currentFingerprintToKey.set(fp, key);

    const cleanName = (s.applicantName || '').trim().toLowerCase();
    const dateKey = getLocalDateKey(s.submittedAt);
    if (
      cleanName &&
      cleanName !== '-' &&
      cleanName !== 'pemohon layanan' &&
      !isLooksLikeServiceName(cleanName, s.serviceTitle) &&
      dateKey
    ) {
      currentNameDateToKey.set(`${cleanName}|${s.serviceId}|${dateKey}`, key);
    }

    const phoneDigits = (s.phone || '').replace(/\D/g, '');
    if (phoneDigits.length >= 8 && phoneDigits !== '081234567890' && dateKey) {
      currentPhoneDateToKey.set(`${phoneDigits.slice(-8)}|${s.serviceId}|${dateKey}`, key);
    }

    (s.files || []).forEach((f) => {
      if (f?.googleDriveViewUrl) {
        currentDriveUrlToKey.set(f.googleDriveViewUrl.toLowerCase(), key);
        const fid = f.googleDriveFileId || extractDriveFileIdFromUrl(f.googleDriveViewUrl);
        if (fid) currentDriveIdToKey.set(fid, key);
      } else if (f?.googleDriveFileId) {
        currentDriveIdToKey.set(f.googleDriveFileId, key);
      }
    });
  };

  cachedSubmissions.forEach((rawS) => {
    if (!rawS?.id || isSubmissionDeleted(rawS, deletedIds, deletedFps)) return;
    const s = enforceSubmissionStatusIntegrity(repairSubmissionFields(rawS), locks);
    const key = s.id.toUpperCase();
    currentMap.set(key, s);
    registerKeysForRecord(s, key);
  });

  const itemsToPersist: SubmissionRecord[] = [];

  for (const rawItem of incomingSubmissions) {
    if (!rawItem.id) continue;
    const item = enforceSubmissionStatusIntegrity(repairSubmissionFields(rawItem), locks);
    if (isSubmissionDeleted(item, deletedIds, deletedFps)) continue;

    let key = item.id.toUpperCase();
    let existing = currentMap.get(key);

    // Cocokkan berdasarkan sidik jari (menit + layanan + pemohon)
    const itemFp = getSubmissionFingerprint(item);
    if (!existing && itemFp && currentFingerprintToKey.has(itemFp)) {
      const matchedKey = currentFingerprintToKey.get(itemFp)!;
      existing = currentMap.get(matchedKey);
      if (existing) key = matchedKey;
    }

    // Cocokkan berdasarkan nama pemohon + layanan + tanggal (toleransi ±1 hari untuk perbedaan zona waktu UTC/WITA)
    if (!existing) {
      const cleanName = (item.applicantName || '').trim().toLowerCase();
      const adjDates = getAdjacentDateKeys(item.submittedAt);
      if (cleanName && cleanName !== '-' && cleanName !== 'pemohon layanan' && adjDates.length > 0) {
        for (const dk of adjDates) {
          const matchedKey = currentNameDateToKey.get(`${cleanName}|${item.serviceId}|${dk}`);
          if (matchedKey) {
            existing = currentMap.get(matchedKey);
            if (existing) {
              key = matchedKey;
              break;
            }
          }
        }
      }
    }

    // Cocokkan berdasarkan nomor HP (8 digit terakhir) + layanan + tanggal (±1 hari)
    if (!existing) {
      const phoneDigits = (item.phone || '').replace(/\D/g, '');
      const adjDates = getAdjacentDateKeys(item.submittedAt);
      if (phoneDigits.length >= 8 && phoneDigits !== '081234567890' && adjDates.length > 0) {
        for (const dk of adjDates) {
          const matchedKey = currentPhoneDateToKey.get(`${phoneDigits.slice(-8)}|${item.serviceId}|${dk}`);
          if (matchedKey) {
            existing = currentMap.get(matchedKey);
            if (existing) {
              key = matchedKey;
              break;
            }
          }
        }
      }
    }

    // Cocokkan berdasarkan tautan file Google Drive atau Drive File ID yang sama persis
    if (!existing && Array.isArray(item.files)) {
      for (const f of item.files) {
        const fid = f?.googleDriveFileId || extractDriveFileIdFromUrl(f?.googleDriveViewUrl);
        const matchedKey =
          (fid ? currentDriveIdToKey.get(fid) : undefined) ||
          (f?.googleDriveViewUrl ? currentDriveUrlToKey.get(f.googleDriveViewUrl.toLowerCase()) : undefined);
        if (matchedKey) {
          existing = currentMap.get(matchedKey);
          if (existing) {
            key = matchedKey;
            break;
          }
        }
      }
    }

    // Jika nomor tiket sama, hanya pisahkan sub-identitas -B apabila nama DAN nomor HP sama-sama valid & benar-benar berbeda orang
    if (existing && existing.applicantName && item.applicantName &&
        existing.applicantName.toLowerCase() !== item.applicantName.toLowerCase() &&
        !existing.applicantName.toLowerCase().includes(item.applicantName.toLowerCase()) &&
        !item.applicantName.toLowerCase().includes(existing.applicantName.toLowerCase()) &&
        existing.applicantName !== '-' && item.applicantName !== '-' &&
        !isLooksLikeServiceName(item.applicantName, item.serviceTitle)) {
      const existingPhoneDigits = (existing.phone || '').replace(/\D/g, '');
      const itemPhoneDigits = (item.phone || '').replace(/\D/g, '');
      const bothHaveDistinctPhones =
        existingPhoneDigits.length >= 8 &&
        itemPhoneDigits.length >= 8 &&
        existingPhoneDigits.slice(-8) !== itemPhoneDigits.slice(-8);
      if (bothHaveDistinctPhones) {
        key = `${key}-B`;
        item.id = key;
        if (isSubmissionDeleted(item, deletedIds, deletedFps)) continue;
        existing = currentMap.get(key);
      }
    }

    if (existing) {
      const merged = resolveMergedSubmission(existing, item, locks);
      currentMap.set(key, merged);
      registerKeysForRecord(merged, key);
      updated++;
    } else {
      const cleanItem = enforceSubmissionStatusIntegrity(repairSubmissionFields(item), locks);
      currentMap.set(key, cleanItem);
      registerKeysForRecord(cleanItem, key);
      added++;
      itemsToPersist.push(cleanItem);
    }
  }

  const resultList = applyStatusLocksToList(Array.from(currentMap.values()), locks);
  resultList.sort((a, b) => parseDateSafe(b.submittedAt).getTime() - parseDateSafe(a.submittedAt).getTime());

  persistLightLocalCache(resultList);

  // Sinkronisasi asinkron di latar belakang ke Firestore & Supabase hanya untuk item baru yang lolos filter hapus
  if (itemsToPersist.length > 0) {
    (async () => {
      try {
        const batch = itemsToPersist.slice(0, 30);
        if (isSupabaseConfigured()) {
          upsertSubmissionsBatchToSupabase(batch).catch(() => {});
        }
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
    await Promise.allSettled([
      isSupabaseConfigured() ? upsertSubmissionToSupabase(updated) : Promise.resolve(false),
      setDoc(doc(db, 'submissions', id), safeData, { merge: true })
    ]);
  } catch (err) {
    console.error('Failed to update submission applicant in Cloud:', err);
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
  const upperIds = new Set(uniqueIds.map((id) => id.toUpperCase()));

  // Kumpulkan sidik jari & path file Supabase Storage sebelum menghapus dari cache
  const targets = cachedSubmissions.filter((item) => upperIds.has(item.id.toUpperCase()));
  const fingerprints = targets
    .map((t) => getSubmissionFingerprint(t))
    .filter((fp): fp is string => Boolean(fp));
  const storagePaths = targets.flatMap((t) =>
    (t.files || []).map((f) => f.supabaseStoragePath).filter((p): p is string => Boolean(p))
  );

  markSubmissionsDeletedLocally(uniqueIds, fingerprints);
  cachedSubmissions = cachedSubmissions.filter((item) => !upperIds.has(item.id.toUpperCase()));
  saveSubmissions([...cachedSubmissions]);
  if (cachedRawDbSubmissions.length > 0) {
    saveRawDbSubmissions(cachedRawDbSubmissions.filter((item) => !upperIds.has(item.id.toUpperCase())));
  }
  notifySubmissionsListeners();

  if (!isSupabaseConfigured()) {
    await Promise.race([
      loadSupabaseConfigFromCloud(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000))
    ]).catch(() => null);
  }

  // Hapus dari Supabase (DB + Storage), Firestore, dan simpan tombstone ke Cloud agar tidak hidup kembali dari Google Sheets / perangkat lain
  const supabasePromise = isSupabaseConfigured()
    ? Promise.allSettled([
        deleteSubmissionsBatchFromSupabase(uniqueIds),
        storagePaths.length > 0 ? deleteFilesFromSupabaseStorage(storagePaths) : Promise.resolve()
      ]).catch((err) => {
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

  await Promise.allSettled([
    supabasePromise,
    firestorePromise,
    persistDeletedRegistryToCloud(uniqueIds, fingerprints)
  ]);
  return true;
}

/**
 * Sinkronisasi / Migrasi seluruh data permohonan & survey yang ada di aplikasi ke Supabase
 */
export async function syncAllDataToSupabase(): Promise<{
  submissionsSynced: number;
  surveysSynced: number;
  failed: number;
  errorMessage?: string;
}> {
  if (!isSupabaseConfigured()) {
    return {
      submissionsSynced: 0,
      surveysSynced: 0,
      failed: cachedSubmissions.length,
      errorMessage: 'Konfigurasi Supabase belum aktif.'
    };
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
    failed: result.failed,
    errorMessage: result.errorMessage
  };
}




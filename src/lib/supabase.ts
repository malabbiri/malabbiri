import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { doc, getDoc, setDoc, deleteDoc, onSnapshot } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';

export interface SupabaseIntegrationConfig {
  url: string;
  anonKey: string;
  bucket: string;
  enabled: boolean;
  updatedAt?: string;
  updatedBy?: string;
  source?: 'env' | 'cloud' | 'local';
}

export const DEFAULT_SUPABASE_BUCKET = 'malabbiri-files';
const SUPABASE_LOCAL_KEY = 'malabbiri_supabase_config_v1';
const SUPABASE_SETTING_DOC_ID = 'supabase_integration';

let cachedConfig: SupabaseIntegrationConfig | null = null;
let cachedClient: SupabaseClient | null = null;
let cachedClientSignature = '';
let configListeners: Array<(cfg: SupabaseIntegrationConfig | null) => void> = [];

export const SUPABASE_SETUP_SQL = `-- ============================================================================
-- SKRIP SQL INTERKONEKSI SUPABASE MALA'BIRI (BIMAS ISLAM KEMENAG KAB. GOWA)
-- Jalankan 1x di Supabase Dashboard -> SQL Editor -> New Query -> Run
-- ============================================================================

-- 1. Tabel Permohonan Layanan (submissions)
CREATE TABLE IF NOT EXISTS public.submissions (
  id TEXT PRIMARY KEY,
  service_id INTEGER NOT NULL,
  service_title TEXT NOT NULL,
  applicant_name TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '-',
  email TEXT,
  address TEXT NOT NULL DEFAULT 'Kabupaten Gowa',
  institution_name TEXT,
  district TEXT,
  submitted_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SUBMITTED',
  status_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  form_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  files JSONB NOT NULL DEFAULT '[]'::jsonb,
  file_urls TEXT,
  checklist_confirmed JSONB,
  officer_notes TEXT,
  verification_code TEXT NOT NULL DEFAULT '',
  epai_grade TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_submissions_submitted_at ON public.submissions (submitted_at DESC);
CREATE INDEX IF NOT EXISTS idx_submissions_status ON public.submissions (status);
CREATE INDEX IF NOT EXISTS idx_submissions_district ON public.submissions (district);

-- 2. Tabel Survey Kepuasan Masyarakat / IKM (surveys)
CREATE TABLE IF NOT EXISTS public.surveys (
  id TEXT PRIMARY KEY,
  submission_id TEXT,
  applicant_name TEXT NOT NULL,
  service_title TEXT NOT NULL,
  overall_rating INTEGER NOT NULL DEFAULT 5,
  ratings JSONB NOT NULL DEFAULT '{}'::jsonb,
  feedback TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_surveys_created_at ON public.surveys (created_at DESC);

-- 3. Berikan Izin Akses Schema & Tabel ke Role Publik Supabase (anon & authenticated)
GRANT USAGE ON SCHEMA public TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.submissions TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.surveys TO anon, authenticated;

-- 4. Aktifkan Row Level Security (RLS) & Kebijakan Akses Publik Terkendali
ALTER TABLE public.submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.surveys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "malabbiri_submissions_all" ON public.submissions;
CREATE POLICY "malabbiri_submissions_all"
  ON public.submissions
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "malabbiri_surveys_select" ON public.surveys;
CREATE POLICY "malabbiri_surveys_select"
  ON public.surveys
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "malabbiri_surveys_insert" ON public.surveys;
CREATE POLICY "malabbiri_surveys_insert"
  ON public.surveys
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "malabbiri_surveys_update" ON public.surveys;
CREATE POLICY "malabbiri_surveys_update"
  ON public.surveys
  FOR UPDATE
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

-- 4B. Trigger Perlindungan Status 100%: Cegah status yang sudah diproses kembali ke SUBMITTED
CREATE OR REPLACE FUNCTION public.prevent_submission_status_regression()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status IS NOT NULL AND OLD.status <> 'SUBMITTED' AND NEW.status = 'SUBMITTED' THEN
    NEW.status := OLD.status;
    NEW.epai_grade := COALESCE(NULLIF(NEW.epai_grade, ''), OLD.epai_grade);
    IF jsonb_array_length(COALESCE(OLD.status_history, '[]'::jsonb)) > jsonb_array_length(COALESCE(NEW.status_history, '[]'::jsonb)) THEN
      NEW.status_history := OLD.status_history;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_submission_status_regression ON public.submissions;
CREATE TRIGGER trg_prevent_submission_status_regression
  BEFORE UPDATE ON public.submissions
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_submission_status_regression();

-- 5. Aktifkan Supabase Realtime agar data langsung muncul di HP & Laptop Petugas
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'submissions'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.submissions;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'surveys'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.surveys;
  END IF;
END $$;

-- 5. Buat Bucket Penyimpanan Berkas (malabbiri-files) - Upload Cepat & Langsung
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('malabbiri-files', 'malabbiri-files', true, 52428800)
ON CONFLICT (id) DO UPDATE SET public = true, file_size_limit = 52428800;

DROP POLICY IF EXISTS "malabbiri_storage_select" ON storage.objects;
CREATE POLICY "malabbiri_storage_select"
  ON storage.objects
  FOR SELECT
  TO anon, authenticated
  USING (bucket_id = 'malabbiri-files');

DROP POLICY IF EXISTS "malabbiri_storage_insert" ON storage.objects;
CREATE POLICY "malabbiri_storage_insert"
  ON storage.objects
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (bucket_id = 'malabbiri-files');

DROP POLICY IF EXISTS "malabbiri_storage_update" ON storage.objects;
CREATE POLICY "malabbiri_storage_update"
  ON storage.objects
  FOR UPDATE
  TO anon, authenticated
  USING (bucket_id = 'malabbiri-files')
  WITH CHECK (bucket_id = 'malabbiri-files');
`;

/**
 * Guardrail keamanan: deteksi dan tolak secret `service_role` key
 * agar hanya kunci publik (`anon` / `sb_publishable_`) yang dipakai di browser.
 */
export function isServiceRoleKey(key: string): boolean {
  const trimmed = (key || '').trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('sb_secret_')) return true;

  // Check standard Supabase JWT payload
  const parts = trimmed.split('.');
  if (parts.length === 3) {
    try {
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      const decoded = JSON.parse(atob(padded));
      if (decoded && decoded.role === 'service_role') {
        return true;
      }
    } catch {
      // ignore non-JWT keys
    }
  }
  return false;
}

export function isValidSupabaseUrl(url: string): boolean {
  const trimmed = (url || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && parsed.hostname.includes('.');
  } catch {
    return false;
  }
}

function getEnvSupabaseConfig(): SupabaseIntegrationConfig | null {
  try {
    const envUrl = (import.meta as any).env?.VITE_SUPABASE_URL?.trim();
    const envKey = (import.meta as any).env?.VITE_SUPABASE_ANON_KEY?.trim();
    const envBucket = (import.meta as any).env?.VITE_SUPABASE_BUCKET?.trim() || DEFAULT_SUPABASE_BUCKET;

    if (envUrl && envKey && isValidSupabaseUrl(envUrl) && !isServiceRoleKey(envKey)) {
      return {
        url: envUrl.replace(/\/+$/, ''),
        anonKey: envKey,
        bucket: envBucket,
        enabled: true,
        source: 'env'
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function readLocalSupabaseConfig(): SupabaseIntegrationConfig | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = localStorage.getItem(SUPABASE_LOCAL_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SupabaseIntegrationConfig;
    if (
      parsed &&
      parsed.enabled !== false &&
      isValidSupabaseUrl(parsed.url) &&
      parsed.anonKey &&
      !isServiceRoleKey(parsed.anonKey)
    ) {
      return {
        ...parsed,
        url: parsed.url.trim().replace(/\/+$/, ''),
        anonKey: parsed.anonKey.trim(),
        bucket: (parsed.bucket || DEFAULT_SUPABASE_BUCKET).trim() || DEFAULT_SUPABASE_BUCKET,
        source: parsed.source || 'local'
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function notifyConfigListeners() {
  const active = getSupabaseConfig();
  configListeners.forEach((cb) => {
    try {
      cb(active);
    } catch {
      // ignore
    }
  });
}

export function onSupabaseConfigChange(cb: (cfg: SupabaseIntegrationConfig | null) => void): () => void {
  configListeners.push(cb);
  return () => {
    configListeners = configListeners.filter((item) => item !== cb);
  };
}

export function getSupabaseConfig(): SupabaseIntegrationConfig | null {
  // 1. Prioritaskan env var (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY) jika sudah dipasang di Vercel / .env
  const envCfg = getEnvSupabaseConfig();
  if (envCfg) return envCfg;

  // 2. Gunakan cache cloud/local
  if (cachedConfig && cachedConfig.enabled && isValidSupabaseUrl(cachedConfig.url) && cachedConfig.anonKey) {
    return cachedConfig;
  }

  const localCfg = readLocalSupabaseConfig();
  if (localCfg) {
    cachedConfig = localCfg;
    return localCfg;
  }

  return null;
}

export function isSupabaseConfigured(): boolean {
  return getSupabaseConfig() !== null;
}

export function getSupabaseClient(): SupabaseClient | null {
  const cfg = getSupabaseConfig();
  if (!cfg || !cfg.enabled) return null;

  const signature = `${cfg.url}::${cfg.anonKey}`;
  if (cachedClient && cachedClientSignature === signature) {
    return cachedClient;
  }

  try {
    cachedClient = createClient(cfg.url, cfg.anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    });
    cachedClientSignature = signature;
    return cachedClient;
  } catch (err) {
    console.warn('Supabase client init warning:', err);
    return null;
  }
}

export function getSupabaseBucketName(): string {
  return getSupabaseConfig()?.bucket || DEFAULT_SUPABASE_BUCKET;
}

/**
 * Muat konfigurasi interkoneksi Supabase dari Firestore agar otomatis sinkron ke seluruh perangkat HP & Laptop
 */
export async function loadSupabaseConfigFromCloud(): Promise<SupabaseIntegrationConfig | null> {
  const envCfg = getEnvSupabaseConfig();
  if (envCfg) return envCfg;

  try {
    const snap = await Promise.race([
      getDoc(doc(db, 'app_settings', SUPABASE_SETTING_DOC_ID)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500))
    ]);
    if (snap && snap.exists()) {
      const data = snap.data() as Partial<SupabaseIntegrationConfig>;
      if (
        data &&
        data.enabled !== false &&
        data.url &&
        data.anonKey &&
        isValidSupabaseUrl(data.url) &&
        !isServiceRoleKey(data.anonKey)
      ) {
        const cleanCfg: SupabaseIntegrationConfig = {
          url: data.url.trim().replace(/\/+$/, ''),
          anonKey: data.anonKey.trim(),
          bucket: (data.bucket || DEFAULT_SUPABASE_BUCKET).trim() || DEFAULT_SUPABASE_BUCKET,
          enabled: true,
          updatedAt: data.updatedAt,
          updatedBy: data.updatedBy,
          source: 'cloud'
        };
        cachedConfig = cleanCfg;
        try {
          localStorage.setItem(SUPABASE_LOCAL_KEY, JSON.stringify(cleanCfg));
        } catch {
          // ignore
        }
        notifyConfigListeners();
        return cleanCfg;
      }
    }
  } catch (err) {
    console.warn('Notice reading Supabase config from cloud:', err);
  }
  return getSupabaseConfig();
}

let isConfigSubscribed = false;
export function initSupabaseConfigListener(): void {
  if (isConfigSubscribed || typeof window === 'undefined') return;
  isConfigSubscribed = true;

  try {
    onSnapshot(
      doc(db, 'app_settings', SUPABASE_SETTING_DOC_ID),
      (snap) => {
        if (snap.exists()) {
          const data = snap.data() as Partial<SupabaseIntegrationConfig>;
          if (
            data &&
            data.enabled !== false &&
            data.url &&
            data.anonKey &&
            isValidSupabaseUrl(data.url) &&
            !isServiceRoleKey(data.anonKey)
          ) {
            const cleanCfg: SupabaseIntegrationConfig = {
              url: data.url.trim().replace(/\/+$/, ''),
              anonKey: data.anonKey.trim(),
              bucket: (data.bucket || DEFAULT_SUPABASE_BUCKET).trim() || DEFAULT_SUPABASE_BUCKET,
              enabled: true,
              updatedAt: data.updatedAt,
              updatedBy: data.updatedBy,
              source: 'cloud'
            };
            const changed =
              !cachedConfig ||
              cachedConfig.url !== cleanCfg.url ||
              cachedConfig.anonKey !== cleanCfg.anonKey ||
              cachedConfig.bucket !== cleanCfg.bucket;
            cachedConfig = cleanCfg;
            try {
              localStorage.setItem(SUPABASE_LOCAL_KEY, JSON.stringify(cleanCfg));
            } catch {
              // ignore
            }
            if (changed) {
              notifyConfigListeners();
            }
          } else if (data && data.enabled === false) {
            cachedConfig = null;
            cachedClient = null;
            cachedClientSignature = '';
            try {
              localStorage.removeItem(SUPABASE_LOCAL_KEY);
            } catch {
              // ignore
            }
            notifyConfigListeners();
          }
        }
      },
      (err) => {
        try {
          handleFirestoreError(err, OperationType.GET, `app_settings/${SUPABASE_SETTING_DOC_ID}`);
        } catch {
          // logged
        }
      }
    );
  } catch {
    // ignore
  }
}

export async function saveSupabaseConfig(
  url: string,
  anonKey: string,
  bucket: string = DEFAULT_SUPABASE_BUCKET,
  officerName: string = 'Petugas Bimas Islam'
): Promise<SupabaseIntegrationConfig> {
  const cleanUrl = url.trim().replace(/\/+$/, '');
  const cleanKey = anonKey.trim();
  const cleanBucket = (bucket || DEFAULT_SUPABASE_BUCKET).trim() || DEFAULT_SUPABASE_BUCKET;

  if (!isValidSupabaseUrl(cleanUrl)) {
    throw new Error('URL Supabase tidak valid. Contoh: https://xxxxxxxx.supabase.co');
  }
  if (!cleanKey) {
    throw new Error('Anon Public Key Supabase tidak boleh kosong.');
  }
  if (isServiceRoleKey(cleanKey)) {
    throw new Error('KEAMANAN: Jangan masukkan service_role / secret key! Gunakan hanya anon / publishable public key.');
  }

  const cfg: SupabaseIntegrationConfig = {
    url: cleanUrl,
    anonKey: cleanKey,
    bucket: cleanBucket,
    enabled: true,
    updatedAt: new Date().toISOString(),
    updatedBy: officerName,
    source: 'cloud'
  };

  cachedConfig = cfg;
  cachedClient = null;
  cachedClientSignature = '';

  try {
    localStorage.setItem(SUPABASE_LOCAL_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }

  try {
    await setDoc(doc(db, 'app_settings', SUPABASE_SETTING_DOC_ID), cfg);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `app_settings/${SUPABASE_SETTING_DOC_ID}`);
  }

  notifyConfigListeners();
  return cfg;
}

export async function clearSupabaseConfig(): Promise<void> {
  cachedConfig = null;
  cachedClient = null;
  cachedClientSignature = '';
  try {
    localStorage.removeItem(SUPABASE_LOCAL_KEY);
  } catch {
    // ignore
  }
  try {
    await deleteDoc(doc(db, 'app_settings', SUPABASE_SETTING_DOC_ID));
  } catch (err) {
    console.warn('Notice clearing Supabase config from cloud:', err);
  }
  notifyConfigListeners();
}

export interface SupabaseTestResult {
  success: boolean;
  dbReady: boolean;
  storageReady: boolean;
  message: string;
}

/**
 * Menguji koneksi ke tabel database 'submissions' dan Storage bucket di Supabase
 */
export async function testSupabaseConnection(
  url?: string,
  anonKey?: string,
  bucket: string = DEFAULT_SUPABASE_BUCKET
): Promise<SupabaseTestResult> {
  const activeCfg = getSupabaseConfig();
  const targetUrl = (url || activeCfg?.url || '').trim().replace(/\/+$/, '');
  const targetKey = (anonKey || activeCfg?.anonKey || '').trim();
  const targetBucket = (bucket || activeCfg?.bucket || DEFAULT_SUPABASE_BUCKET).trim();

  if (!isValidSupabaseUrl(targetUrl)) {
    return {
      success: false,
      dbReady: false,
      storageReady: false,
      message: 'URL Project Supabase tidak valid. Pastikan diawali https:// (contoh: https://abcxyz.supabase.co).'
    };
  }
  if (!targetKey) {
    return {
      success: false,
      dbReady: false,
      storageReady: false,
      message: 'Anon Public Key Supabase belum diisi.'
    };
  }
  if (isServiceRoleKey(targetKey)) {
    return {
      success: false,
      dbReady: false,
      storageReady: false,
      message: 'DITOLAK: Anda memasukkan service_role/secret key. Demi keamanan, gunakan hanya anon / publishable public key!'
    };
  }

  try {
    const testClient = createClient(targetUrl, targetKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });

    // 1. Uji query tabel submissions
    const { error: dbError } = await testClient
      .from('submissions')
      .select('id')
      .limit(1);

    const dbReady = !dbError;

    // 2. Uji akses storage bucket
    const { error: storageError } = await testClient
      .storage
      .from(targetBucket)
      .list('', { limit: 1 });

    const storageReady = !storageError;

    if (dbReady && storageReady) {
      return {
        success: true,
        dbReady: true,
        storageReady: true,
        message: `Koneksi Sukses! Tabel database 'submissions' dan Storage Bucket '${targetBucket}' aktif & siap menerima berkas secara real-time.`
      };
    }

    if (!dbReady && !storageReady) {
      return {
        success: false,
        dbReady: false,
        storageReady: false,
        message: `Koneksi ke server Supabase tercapai, namun tabel/bucket belum siap (${dbError?.message || storageError?.message}). Silakan jalankan Skrip SQL Setup pada Supabase SQL Editor.`
      };
    }

    const isPermissionErr =
      dbError?.code === '42501' || (dbError?.message || '').toLowerCase().includes('permission denied');

    return {
      success: false,
      dbReady,
      storageReady,
      message: !dbReady
        ? isPermissionErr
          ? `Storage bucket '${targetBucket}' siap, namun tabel 'submissions' belum memiliki izin akses (permission denied). Salin & jalankan ulang Skrip SQL Setup terbaru di Supabase SQL Editor (bagian GRANT & RLS).`
          : `Storage bucket '${targetBucket}' siap, namun tabel 'submissions' belum dapat diakses (${dbError?.message}). Jalankan Skrip SQL Setup di Supabase SQL Editor.`
        : `Tabel 'submissions' siap, namun Storage Bucket '${targetBucket}' belum dapat diakses (${storageError?.message}). Pastikan bucket sudah dibuat & bersifat Public.`
    };
  } catch (err: any) {
    return {
      success: false,
      dbReady: false,
      storageReady: false,
      message: `Gagal menghubungi Supabase: ${err?.message || 'Periksa URL dan koneksi internet Anda.'}`
    };
  }
}

if (typeof window !== 'undefined') {
  initSupabaseConfigListener();
}

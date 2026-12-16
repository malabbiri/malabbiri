import React, { useState, useEffect } from 'react';
import {
  X,
  Database,
  CheckCircle2,
  AlertCircle,
  Copy,
  Check,
  ExternalLink,
  Loader2,
  HelpCircle,
  ShieldCheck,
  RefreshCw,
  HardDriveUpload,
  Unplug,
  Zap,
  Lock
} from 'lucide-react';
import {
  DEFAULT_SUPABASE_BUCKET,
  SUPABASE_SETUP_SQL,
  getSupabaseConfig,
  loadSupabaseConfigFromCloud,
  saveSupabaseConfig,
  clearSupabaseConfig,
  testSupabaseConnection,
  isServiceRoleKey,
  SupabaseTestResult
} from '../lib/supabase';
import { syncAllDataToSupabase } from '../utils/storage';

interface SupabaseIntegrationModalProps {
  isOpen: boolean;
  onClose: () => void;
  officerName?: string;
  onSyncSuccess?: () => void;
}

export const SupabaseIntegrationModal: React.FC<SupabaseIntegrationModalProps> = ({
  isOpen,
  onClose,
  officerName,
  onSyncSuccess
}) => {
  const [url, setUrl] = useState('');
  const [anonKey, setAnonKey] = useState('');
  const [bucket, setBucket] = useState(DEFAULT_SUPABASE_BUCKET);
  const [configSource, setConfigSource] = useState<'env' | 'cloud' | 'local' | undefined>(undefined);

  const [isTesting, setIsTesting] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isMigrating, setIsMigrating] = useState(false);
  const [isDisconnecting, setIsDisconnecting] = useState(false);

  const [testResult, setTestResult] = useState<SupabaseTestResult | null>(null);
  const [migrateNotice, setMigrateNotice] = useState<{ success: boolean; message: string } | null>(null);
  const [savedSuccess, setSavedSuccess] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copiedSql, setCopiedSql] = useState(false);
  const [copiedEnv, setCopiedEnv] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setTestResult(null);
    setMigrateNotice(null);
    setSavedSuccess(false);
    setSaveError(null);

    const applyCfg = (cfg: ReturnType<typeof getSupabaseConfig>) => {
      if (cfg) {
        setUrl(cfg.url);
        setAnonKey(cfg.anonKey);
        setBucket(cfg.bucket || DEFAULT_SUPABASE_BUCKET);
        setConfigSource(cfg.source);
      } else {
        setUrl('');
        setAnonKey('');
        setBucket(DEFAULT_SUPABASE_BUCKET);
        setConfigSource(undefined);
      }
    };

    applyCfg(getSupabaseConfig());
    loadSupabaseConfigFromCloud().then((cloudCfg) => {
      if (cloudCfg) applyCfg(cloudCfg);
    });
  }, [isOpen]);

  if (!isOpen) return null;

  const isEnvLocked = configSource === 'env';
  const activeCfg = getSupabaseConfig();
  const isConnected = !!activeCfg?.enabled;
  const keyLooksSecret = isServiceRoleKey(anonKey);

  const handleCopySql = () => {
    navigator.clipboard.writeText(SUPABASE_SETUP_SQL);
    setCopiedSql(true);
    setTimeout(() => setCopiedSql(false), 2500);
  };

  const handleCopyEnv = () => {
    const snippet = `VITE_SUPABASE_URL=${url.trim() || 'https://PROJECT-ID.supabase.co'}\nVITE_SUPABASE_ANON_KEY=${anonKey.trim() || 'eyJ...'}\nVITE_SUPABASE_BUCKET=${bucket.trim() || DEFAULT_SUPABASE_BUCKET}`;
    navigator.clipboard.writeText(snippet);
    setCopiedEnv(true);
    setTimeout(() => setCopiedEnv(false), 2500);
  };

  const handleTest = async () => {
    setSaveError(null);
    setTestResult(null);
    setIsTesting(true);
    try {
      const res = await testSupabaseConnection(url, anonKey, bucket);
      setTestResult(res);
    } catch (err: any) {
      setTestResult({
        success: false,
        dbReady: false,
        storageReady: false,
        message: err?.message || 'Gagal menguji koneksi ke Supabase.'
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleSave = async () => {
    setSaveError(null);
    setSavedSuccess(false);
    setIsSaving(true);
    try {
      const saved = await saveSupabaseConfig(
        url,
        anonKey,
        bucket,
        officerName || 'Petugas Bimas Islam'
      );
      setConfigSource(saved.source || 'cloud');
      setSavedSuccess(true);
      if (onSyncSuccess) onSyncSuccess();
      setTimeout(() => setSavedSuccess(false), 3500);
    } catch (err: any) {
      setSaveError(err?.message || 'Gagal menyimpan konfigurasi Supabase.');
    } finally {
      setIsSaving(false);
    }
  };

  const handleMigrateAll = async () => {
    setMigrateNotice(null);
    setIsMigrating(true);
    try {
      const res = await syncAllDataToSupabase();
      const baseMsg = `Sinkronisasi selesai: ${res.submissionsSynced} permohonan & ${res.surveysSynced} survei IKM berhasil dikirim ke Supabase${res.failed > 0 ? ` (${res.failed} gagal)` : ''}.`;
      const isPermErr =
        res.errorMessage &&
        (res.errorMessage.includes('42501') || res.errorMessage.toLowerCase().includes('permission denied'));
      const detailHint = res.errorMessage
        ? isPermErr
          ? ` Penyebab: ${res.errorMessage}. Silakan salin & jalankan ulang Skrip SQL di bawah pada Supabase SQL Editor untuk memberikan izin GRANT tabel.`
          : ` Penyebab: ${res.errorMessage}`
        : '';
      setMigrateNotice({
        success: res.failed === 0,
        message: baseMsg + detailHint
      });
      if (onSyncSuccess) onSyncSuccess();
    } catch (err: any) {
      setMigrateNotice({
        success: false,
        message: err?.message || 'Gagal menyinkronkan data ke Supabase.'
      });
    } finally {
      setIsMigrating(false);
    }
  };

  const handleDisconnect = async () => {
    if (isEnvLocked) return;
    setIsDisconnecting(true);
    try {
      await clearSupabaseConfig();
      setUrl('');
      setAnonKey('');
      setBucket(DEFAULT_SUPABASE_BUCKET);
      setConfigSource(undefined);
      setTestResult(null);
      setMigrateNotice(null);
      if (onSyncSuccess) onSyncSuccess();
    } finally {
      setIsDisconnecting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto flex items-center justify-center p-3 sm:p-6 bg-slate-900/55 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="relative w-full max-w-3xl bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xl flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="bg-emerald-800 px-6 py-4 flex items-center justify-between flex-shrink-0 text-white">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-white/15 border border-white/20 flex items-center justify-center text-white">
              <Database className="w-5 h-5 text-emerald-200" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white flex items-center gap-2 flex-wrap">
                <span>Interkoneksi Supabase (Database & Storage Cepat)</span>
                <span className="px-2 py-0.5 rounded-full bg-emerald-950/60 text-emerald-100 border border-emerald-500/50 text-[10px] font-semibold">
                  PostgreSQL + Realtime + Bucket
                </span>
              </h3>
              <p className="text-xs text-emerald-100 mt-0.5">
                Solusi pengiriman berkas instan tanpa keterlambatan & sinkronisasi real-time antar HP dan komputer petugas
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-emerald-100 hover:text-white hover:bg-emerald-900 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-5 text-slate-800 bg-slate-50">
          {/* Status Banner */}
          <div
            className={`p-4 rounded-xl border flex items-start gap-3.5 shadow-xs ${
              isConnected
                ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                : 'bg-amber-50 border-amber-200 text-amber-950'
            }`}
          >
            {isConnected ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-700 flex-shrink-0 mt-0.5" />
            ) : (
              <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
            )}
            <div className="text-xs space-y-1 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-bold text-sm text-slate-900">
                  {isConnected ? 'Interkoneksi Supabase Aktif' : 'Supabase Belum Dikonfigurasi'}
                </span>
                {isConnected && (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-700 text-white text-[10px] font-bold">
                    {configSource === 'env' ? 'Sumber: Environment Vercel/.env' : 'Sumber: Sinkronisasi Cloud MALA\'BIRI'}
                  </span>
                )}
              </div>
              <p className="text-slate-600 leading-relaxed">
                {isConnected
                  ? 'Setiap permohonan dan berkas PDF/gambar baru langsung disimpan ke Supabase Storage & tabel PostgreSQL secara paralel bersama Cloud Firestore sehingga langsung tampil di panel petugas tanpa tertunda.'
                  : 'Ikuti 4 langkah mudah di bawah ini untuk menghubungkan aplikasi MALA\'BIRI ke proyek Supabase gratis Anda agar upload laporan warga jauh lebih cepat dan tahan gagal.'}
              </p>
            </div>
          </div>

          {/* Form Konfigurasi */}
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4 shadow-xs">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider flex items-center gap-1.5">
                <Zap className="w-4 h-4 text-emerald-700" />
                <span>Kredensial Koneksi Supabase (Aman untuk Browser)</span>
              </h4>
              <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
                <Lock className="w-3 h-3" />
                <span>Hanya gunakan Anon Public Key</span>
              </span>
            </div>

            {isEnvLocked && (
              <div className="p-3 rounded-lg bg-blue-50 border border-blue-200 text-blue-900 text-xs">
                Koneksi saat ini dikunci otomatis dari Environment Variables Vercel (<code className="font-mono font-bold">VITE_SUPABASE_URL</code> &amp; <code className="font-mono font-bold">VITE_SUPABASE_ANON_KEY</code>). Anda tetap dapat menguji koneksi dan menyinkronkan data.
              </div>
            )}

            <div className="grid grid-cols-1 gap-3.5">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Project URL Supabase <span className="text-rose-600">*</span>
                </label>
                <input
                  type="url"
                  value={url}
                  disabled={isEnvLocked}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://xxxxxxxxxxxx.supabase.co"
                  className="w-full px-3.5 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-slate-900 text-xs font-mono placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:bg-white disabled:opacity-70"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Anon Public Key (API Key Publik) <span className="text-rose-600">*</span>
                </label>
                <input
                  type="text"
                  value={anonKey}
                  disabled={isEnvLocked}
                  onChange={(e) => setAnonKey(e.target.value)}
                  placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9... atau sb_publishable_..."
                  className={`w-full px-3.5 py-2.5 rounded-lg bg-slate-50 border text-slate-900 text-xs font-mono placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:bg-white disabled:opacity-70 ${
                    keyLooksSecret
                      ? 'border-rose-400 focus:ring-rose-500 bg-rose-50'
                      : 'border-slate-200 focus:ring-emerald-600'
                  }`}
                />
                {keyLooksSecret ? (
                  <p className="text-[11px] text-rose-700 font-bold mt-1">
                    Peringatan Keamanan: Anda menempelkan kunci rahasia (service_role / sb_secret_). Demi keamanan, silakan ganti dengan kunci publik anon (role: anon / sb_publishable_).
                  </p>
                ) : (
                  <p className="text-[11px] text-slate-500 mt-1">
                    Diambil dari Supabase Dashboard &rarr; Project Settings &rarr; API &rarr; bagian <strong>anon public</strong>. Jangan pernah memasukkan <em>service_role</em> key di aplikasi.
                  </p>
                )}
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Nama Bucket Storage
                </label>
                <input
                  type="text"
                  value={bucket}
                  disabled={isEnvLocked}
                  onChange={(e) => setBucket(e.target.value)}
                  placeholder="malabbiri-files"
                  className="w-full px-3.5 py-2 rounded-lg bg-slate-50 border border-slate-200 text-slate-900 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:bg-white disabled:opacity-70"
                />
              </div>
            </div>

            {saveError && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-600 flex-shrink-0" />
                <span>{saveError}</span>
              </div>
            )}

            {testResult && (
              <div
                className={`p-3 rounded-lg text-xs flex items-start gap-2 border ${
                  testResult.success
                    ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                    : 'bg-rose-50 text-rose-900 border-rose-200'
                }`}
              >
                {testResult.success ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 flex-shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-600 flex-shrink-0 mt-0.5" />
                )}
                <div className="space-y-1">
                  <p className="font-semibold">{testResult.message}</p>
                  <div className="flex items-center gap-3 text-[11px]">
                    <span>
                      Tabel Database: <strong>{testResult.dbReady ? 'Siap' : 'Belum Siap'}</strong>
                    </span>
                    <span>•</span>
                    <span>
                      Storage Bucket: <strong>{testResult.storageReady ? 'Siap' : 'Belum Siap'}</strong>
                    </span>
                  </div>
                </div>
              </div>
            )}

            {migrateNotice && (
              <div
                className={`p-3 rounded-lg text-xs flex items-start gap-2 border ${
                  migrateNotice.success
                    ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                    : 'bg-amber-50 text-amber-900 border-amber-200'
                }`}
              >
                {migrateNotice.success ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 flex-shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5" />
                )}
                <span className="font-medium leading-relaxed">{migrateNotice.message}</span>
              </div>
            )}

            {/* Action Buttons */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleTest}
                  disabled={isTesting || !url.trim() || !anonKey.trim() || keyLooksSecret}
                  className="px-3.5 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold flex items-center gap-1.5 border border-slate-200 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {isTesting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-700" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5 text-emerald-700" />
                  )}
                  <span>{isTesting ? 'Menguji...' : 'Uji Koneksi DB & Storage'}</span>
                </button>

                {!isEnvLocked && (
                  <button
                    type="button"
                    onClick={handleSave}
                    disabled={isSaving || !url.trim() || !anonKey.trim() || keyLooksSecret}
                    className="px-4 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                  >
                    {isSaving ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : savedSuccess ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {isSaving
                        ? 'Menyimpan...'
                        : savedSuccess
                        ? 'Aktif di Semua Perangkat!'
                        : 'Simpan & Aktifkan ke Semua Perangkat'}
                    </span>
                  </button>
                )}
              </div>

              <div className="flex items-center gap-2">
                {isConnected && (
                  <button
                    type="button"
                    onClick={handleMigrateAll}
                    disabled={isMigrating}
                    className="px-3.5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-bold flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                    title="Salin semua data permohonan & survei yang sudah ada ke Supabase"
                  >
                    {isMigrating ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <HardDriveUpload className="w-3.5 h-3.5" />
                    )}
                    <span>{isMigrating ? 'Menyinkronkan...' : 'Sinkronkan Data ke Supabase'}</span>
                  </button>
                )}

                {isConnected && !isEnvLocked && (
                  <button
                    type="button"
                    onClick={handleDisconnect}
                    disabled={isDisconnecting}
                    className="px-3 py-2 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold flex items-center gap-1 border border-rose-200 transition-colors cursor-pointer"
                  >
                    <Unplug className="w-3.5 h-3.5" />
                    <span>Putuskan</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Panduan 4 Langkah Setup Supabase */}
          <div className="space-y-3">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-900 flex items-center gap-2">
              <HelpCircle className="w-4 h-4 text-emerald-700" />
              <span>Panduan Aktivasi Interkoneksi Supabase (Sekali Saja)</span>
            </h4>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-1.5 shadow-xs">
                <div className="w-6 h-6 rounded-full bg-emerald-50 text-emerald-800 font-bold text-xs flex items-center justify-center border border-emerald-200">
                  1
                </div>
                <h5 className="font-bold text-xs text-slate-900">Buat Project Supabase</h5>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Buka{' '}
                  <a
                    href="https://supabase.com/dashboard"
                    target="_blank"
                    rel="noreferrer"
                    className="text-emerald-700 font-semibold underline inline-flex items-center gap-0.5"
                  >
                    supabase.com <ExternalLink className="w-3 h-3" />
                  </a>{' '}
                  lalu buat <strong>New Project</strong> (pilih region terdekat seperti <em>Singapore</em>).
                </p>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-1.5 shadow-xs">
                <div className="w-6 h-6 rounded-full bg-emerald-50 text-emerald-800 font-bold text-xs flex items-center justify-center border border-emerald-200">
                  2
                </div>
                <h5 className="font-bold text-xs text-slate-900">Jalankan Skrip SQL</h5>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Masuk ke menu <strong>SQL Editor &rarr; New Query</strong>, salin skrip SQL di bawah ini, tempelkan, lalu klik <strong>Run</strong> (otomatis membuat tabel, Realtime, &amp; Storage bucket <code className="font-mono">malabbiri-files</code>).
                </p>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-1.5 shadow-xs">
                <div className="w-6 h-6 rounded-full bg-emerald-50 text-emerald-800 font-bold text-xs flex items-center justify-center border border-emerald-200">
                  3
                </div>
                <h5 className="font-bold text-xs text-slate-900">Tempel URL &amp; Anon Key</h5>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Buka <strong>Project Settings &rarr; API</strong>, salin <em>Project URL</em> dan <em>anon public key</em> ke kotak di atas, klik <strong>Uji Koneksi</strong> lalu <strong>Simpan &amp; Aktifkan</strong>.
                </p>
              </div>

              <div className="bg-white border border-slate-200 rounded-xl p-3.5 space-y-1.5 shadow-xs">
                <div className="w-6 h-6 rounded-full bg-emerald-50 text-emerald-800 font-bold text-xs flex items-center justify-center border border-emerald-200">
                  4
                </div>
                <h5 className="font-bold text-xs text-slate-900">Opsional: Env Vercel</h5>
                <p className="text-[11px] text-slate-600 leading-relaxed">
                  Agar tertanam permanen di build Vercel <code className="font-mono">malabbiri.vercel.app</code>, tambahkan juga variabel <code className="font-mono">VITE_SUPABASE_URL</code> dan <code className="font-mono">VITE_SUPABASE_ANON_KEY</code> di Vercel Settings.
                </p>
              </div>
            </div>
          </div>

          {/* Skrip SQL Setup Siap Pakai */}
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs">
            <div className="bg-slate-100 px-4 py-2.5 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
              <span className="text-xs font-mono font-bold text-slate-700">
                Skrip SQL Setup Supabase (Tabel, RLS, Realtime &amp; Bucket Storage)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyEnv}
                  className="px-2.5 py-1 rounded-lg bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 text-[11px] font-semibold flex items-center gap-1 transition-colors cursor-pointer"
                >
                  {copiedEnv ? <Check className="w-3 h-3 text-emerald-700" /> : <Copy className="w-3 h-3" />}
                  <span>{copiedEnv ? 'Env Tersalin!' : 'Salin Format Env Vercel'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleCopySql}
                  className="px-3 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  {copiedSql ? (
                    <>
                      <Check className="w-3.5 h-3.5" />
                      <span>SQL Tersalin!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Salin Skrip SQL</span>
                    </>
                  )}
                </button>
              </div>
            </div>
            <pre className="p-4 text-[11px] font-mono text-slate-800 bg-slate-50 overflow-x-auto max-h-56 scrollbar-thin">
              {SUPABASE_SETUP_SQL}
            </pre>
          </div>
        </div>

        {/* Footer */}
        <div className="bg-white px-6 py-3.5 border-t border-slate-200 flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 text-xs text-slate-600">
            <ShieldCheck className="w-4 h-4 text-emerald-700" />
            <span>Dual-Sync Aktif: Data aman di Supabase + Cloud Firestore MALA&apos;BIRI</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold transition-colors cursor-pointer"
          >
            Tutup
          </button>
        </div>
      </div>
    </div>
  );
};

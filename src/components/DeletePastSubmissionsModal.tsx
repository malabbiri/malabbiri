import React, { useMemo, useState, useEffect } from 'react';
import {
  X,
  Trash2,
  Calendar,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  ShieldAlert,
  Clock
} from 'lucide-react';
import { SubmissionRecord } from '../types';
import {
  getCurrentMonthYear,
  getPreviousMonthYear,
  getSubmissionMonthYear,
  isPastMonthSubmission,
  isSpecificMonthYearSubmission,
  formatIndoDate,
  parseDateSafe
} from '../utils/date';
import { deleteMultipleSubmissions } from '../utils/storage';

interface DeletePastSubmissionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  submissions: SubmissionRecord[];
  onDeleted: (deletedCount: number, scopeLabel: string) => void;
}

type DeleteScope = 'LAST_MONTH' | 'ALL_PAST_MONTHS' | 'SPECIFIC_MONTH';

interface PastMonthOption {
  key: string;
  month: number;
  year: number;
  label: string;
  count: number;
}

const ACTIVE_PENDING_STATUSES = new Set([
  'SUBMITTED',
  'VERIFYING',
  'REVIEW',
  'REVISION_NEEDED'
]);

export const DeletePastSubmissionsModal: React.FC<DeletePastSubmissionsModalProps> = ({
  isOpen,
  onClose,
  submissions,
  onDeleted
}) => {
  const currentMonthInfo = useMemo(() => getCurrentMonthYear(), []);
  const prevMonthInfo = useMemo(() => getPreviousMonthYear(), []);

  // Semua permohonan dari bulan lalu / bulan yang sudah lewat (ketat: hanya tanggal valid sebelum bulan berjalan)
  const allPastSubmissions = useMemo(() => {
    return (Array.isArray(submissions) ? submissions : []).filter(
      (s) => s && s.id && isPastMonthSubmission(s.submittedAt)
    );
  }, [submissions]);

  // Permohonan khusus bulan lalu
  const lastMonthSubmissions = useMemo(() => {
    return allPastSubmissions.filter((s) =>
      isSpecificMonthYearSubmission(s.submittedAt, prevMonthInfo.month, prevMonthInfo.year)
    );
  }, [allPastSubmissions, prevMonthInfo.month, prevMonthInfo.year]);

  // Daftar bulan-tahun yang sudah lewat yang tersedia dalam data (urut terbaru ke terlama)
  const pastMonthOptions = useMemo<PastMonthOption[]>(() => {
    const map = new Map<string, PastMonthOption>();
    allPastSubmissions.forEach((s) => {
      const my = getSubmissionMonthYear(s.submittedAt);
      const key = `${my.year}-${String(my.month).padStart(2, '0')}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, {
          key,
          month: my.month,
          year: my.year,
          label: my.label,
          count: 1
        });
      }
    });
    return Array.from(map.values()).sort((a, b) => {
      if (a.year !== b.year) return b.year - a.year;
      return b.month - a.month;
    });
  }, [allPastSubmissions]);

  const [scope, setScope] = useState<DeleteScope>('LAST_MONTH');
  const [selectedMonthKey, setSelectedMonthKey] = useState<string>('');
  const [protectInProgress, setProtectInProgress] = useState<boolean>(true);
  const [isDeleting, setIsDeleting] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string>('');

  // Reset pilihan secara cerdas setiap kali modal dibuka
  useEffect(() => {
    if (!isOpen) return;
    setErrorMessage('');
    setIsDeleting(false);
    setProtectInProgress(true);
    if (lastMonthSubmissions.length > 0) {
      setScope('LAST_MONTH');
    } else if (allPastSubmissions.length > 0) {
      setScope('ALL_PAST_MONTHS');
    } else {
      setScope('LAST_MONTH');
    }
    if (pastMonthOptions.length > 0) {
      setSelectedMonthKey(pastMonthOptions[0].key);
    } else {
      setSelectedMonthKey('');
    }
  }, [isOpen, lastMonthSubmissions.length, allPastSubmissions.length, pastMonthOptions]);

  // Kumpulan data sesuai periode yang dipilih (sebelum filter status)
  const scopeMatchedSubmissions = useMemo(() => {
    if (scope === 'LAST_MONTH') {
      return lastMonthSubmissions;
    }
    if (scope === 'SPECIFIC_MONTH') {
      const opt = pastMonthOptions.find((o) => o.key === selectedMonthKey);
      if (!opt) return [];
      return allPastSubmissions.filter((s) =>
        isSpecificMonthYearSubmission(s.submittedAt, opt.month, opt.year)
      );
    }
    return allPastSubmissions;
  }, [scope, lastMonthSubmissions, allPastSubmissions, pastMonthOptions, selectedMonthKey]);

  const protectedCount = useMemo(() => {
    return scopeMatchedSubmissions.filter((s) => ACTIVE_PENDING_STATUSES.has(s.status)).length;
  }, [scopeMatchedSubmissions]);

  // Daftar akhir yang benar-benar akan dihapus
  const targetSubmissions = useMemo(() => {
    const filtered = protectInProgress
      ? scopeMatchedSubmissions.filter((s) => !ACTIVE_PENDING_STATUSES.has(s.status))
      : scopeMatchedSubmissions;
    return [...filtered].sort(
      (a, b) => parseDateSafe(b.submittedAt).getTime() - parseDateSafe(a.submittedAt).getTime()
    );
  }, [scopeMatchedSubmissions, protectInProgress]);

  // Ringkasan jumlah per bulan untuk target yang akan dihapus
  const targetMonthlyBreakdown = useMemo(() => {
    const map = new Map<string, { label: string; count: number; year: number; month: number }>();
    targetSubmissions.forEach((s) => {
      const my = getSubmissionMonthYear(s.submittedAt);
      const key = `${my.year}-${my.month}`;
      const cur = map.get(key);
      if (cur) {
        cur.count += 1;
      } else {
        map.set(key, { label: my.label, count: 1, year: my.year, month: my.month });
      }
    });
    return Array.from(map.values()).sort((a, b) =>
      a.year !== b.year ? b.year - a.year : b.month - a.month
    );
  }, [targetSubmissions]);

  const activeScopeLabel = useMemo(() => {
    if (scope === 'LAST_MONTH') return `Bulan Lalu (${prevMonthInfo.label})`;
    if (scope === 'SPECIFIC_MONTH') {
      const opt = pastMonthOptions.find((o) => o.key === selectedMonthKey);
      return opt ? `Bulan ${opt.label}` : 'Bulan Tertentu';
    }
    return `Semua Bulan Yang Sudah Lewat (< ${currentMonthInfo.label})`;
  }, [scope, prevMonthInfo.label, pastMonthOptions, selectedMonthKey, currentMonthInfo.label]);

  if (!isOpen) return null;

  const handleConfirmDelete = async () => {
    if (targetSubmissions.length === 0 || isDeleting) return;
    setIsDeleting(true);
    setErrorMessage('');
    try {
      const ids = targetSubmissions.map((s) => s.id);
      await deleteMultipleSubmissions(ids);
      onDeleted(ids.length, activeScopeLabel);
      onClose();
    } catch (err: any) {
      console.error('Gagal menghapus permohonan bulan lalu/lewat:', err);
      setErrorMessage(
        err?.message || 'Terjadi kendala saat menghapus data. Silakan coba lagi.'
      );
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/65 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="bg-white rounded-2xl max-w-xl w-full max-h-[92vh] overflow-y-auto shadow-2xl border border-slate-200 flex flex-col animate-in zoom-in-95 duration-200">
        {/* Header Modal */}
        <div className="p-5 bg-gradient-to-r from-rose-900 via-rose-800 to-slate-900 text-white rounded-t-2xl flex items-center justify-between sticky top-0 z-10 shadow-sm">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-500/25 border border-rose-300/40 flex items-center justify-center text-rose-100 flex-shrink-0">
              <Trash2 className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white leading-snug">
                Hapus Permohonan Bulan Lalu / Sudah Lewat
              </h3>
              <p className="text-[11px] text-rose-100/90 font-medium mt-0.5">
                Bersihkan arsip bulan sebelumnya • Bulan berjalan ({currentMonthInfo.label}) tetap aman
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isDeleting}
            className="w-8 h-8 rounded-lg bg-white/10 hover:bg-white/20 text-white flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body Modal */}
        <div className="p-5 sm:p-6 space-y-5 text-xs text-slate-700">
          {/* Info Bulan Berjalan Aman */}
          <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 flex items-start gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 flex-shrink-0 mt-0.5" />
            <div className="leading-relaxed text-[11px] font-medium">
              Permohonan yang masuk pada bulan berjalan <strong>{currentMonthInfo.label}</strong> tidak akan ikut terhapus oleh fitur ini.
            </div>
          </div>

          {allPastSubmissions.length === 0 ? (
            <div className="p-6 rounded-xl bg-slate-50 border border-slate-200 text-center space-y-2">
              <div className="w-10 h-10 rounded-xl bg-slate-200/70 text-slate-500 flex items-center justify-center mx-auto">
                <Calendar className="w-5 h-5" />
              </div>
              <h4 className="text-sm font-bold text-slate-900">
                Tidak Ada Permohonan Bulan Lalu / Sudah Lewat
              </h4>
              <p className="text-[11px] text-slate-500 max-w-sm mx-auto leading-relaxed">
                Seluruh data yang tersimpan saat ini berasal dari bulan berjalan ({currentMonthInfo.label}). Tidak ada arsip bulan sebelumnya untuk dihapus.
              </p>
            </div>
          ) : (
            <>
              {/* 1. Pilih Periode Penghapusan */}
              <div className="space-y-2.5">
                <label className="block text-xs font-bold text-slate-900">
                  1. Pilih Periode Permohonan yang Akan Dihapus:
                </label>

                <div className="space-y-2">
                  {/* Opsi A: Bulan Lalu Saja */}
                  <label
                    className={`flex items-center justify-between gap-3 p-3 rounded-xl border cursor-pointer transition-all ${
                      scope === 'LAST_MONTH'
                        ? 'bg-rose-50/70 border-rose-400 ring-1 ring-rose-400'
                        : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      <input
                        type="radio"
                        name="deleteScope"
                        checked={scope === 'LAST_MONTH'}
                        onChange={() => setScope('LAST_MONTH')}
                        className="w-4 h-4 text-rose-700 focus:ring-rose-500 cursor-pointer"
                      />
                      <div>
                        <span className="font-bold text-slate-900 block">
                          Bulan Lalu Saja ({prevMonthInfo.label})
                        </span>
                        <span className="text-[11px] text-slate-500">
                          Menghapus permohonan yang masuk pada bulan {prevMonthInfo.label}
                        </span>
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-slate-800 font-bold text-[11px] flex-shrink-0">
                      {lastMonthSubmissions.length} data
                    </span>
                  </label>

                  {/* Opsi B: Semua Bulan Yang Sudah Lewat */}
                  <label
                    className={`flex items-center justify-between gap-3 p-3 rounded-xl border cursor-pointer transition-all ${
                      scope === 'ALL_PAST_MONTHS'
                        ? 'bg-rose-50/70 border-rose-400 ring-1 ring-rose-400'
                        : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      <input
                        type="radio"
                        name="deleteScope"
                        checked={scope === 'ALL_PAST_MONTHS'}
                        onChange={() => setScope('ALL_PAST_MONTHS')}
                        className="w-4 h-4 text-rose-700 focus:ring-rose-500 cursor-pointer"
                      />
                      <div>
                        <span className="font-bold text-slate-900 block">
                          Semua Bulan Yang Sudah Lewat
                        </span>
                        <span className="text-[11px] text-slate-500">
                          Seluruh permohonan sebelum bulan {currentMonthInfo.label}
                        </span>
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-slate-800 font-bold text-[11px] flex-shrink-0">
                      {allPastSubmissions.length} data
                    </span>
                  </label>

                  {/* Opsi C: Pilih Bulan & Tahun Tertentu */}
                  <div
                    className={`p-3 rounded-xl border transition-all space-y-2.5 ${
                      scope === 'SPECIFIC_MONTH'
                        ? 'bg-rose-50/70 border-rose-400 ring-1 ring-rose-400'
                        : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <label className="flex items-center justify-between gap-3 cursor-pointer">
                      <div className="flex items-center gap-2.5">
                        <input
                          type="radio"
                          name="deleteScope"
                          checked={scope === 'SPECIFIC_MONTH'}
                          onChange={() => setScope('SPECIFIC_MONTH')}
                          className="w-4 h-4 text-rose-700 focus:ring-rose-500 cursor-pointer"
                        />
                        <div>
                          <span className="font-bold text-slate-900 block">
                            Pilih Bulan & Tahun Tertentu
                          </span>
                          <span className="text-[11px] text-slate-500">
                            Pilih satu bulan spesifik yang telah lewat
                          </span>
                        </div>
                      </div>
                      <span className="px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-slate-800 font-bold text-[11px] flex-shrink-0">
                        {pastMonthOptions.length} bulan
                      </span>
                    </label>

                    {scope === 'SPECIFIC_MONTH' && pastMonthOptions.length > 0 && (
                      <div className="pl-6">
                        <select
                          value={selectedMonthKey}
                          onChange={(e) => setSelectedMonthKey(e.target.value)}
                          className="w-full px-3 py-2 rounded-lg bg-white border border-rose-300 text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-rose-500"
                        >
                          {pastMonthOptions.map((opt) => (
                            <option key={opt.key} value={opt.key}>
                              {opt.label} ({opt.count} permohonan)
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* 2. Perlindungan Permohonan yang Masih Diproses */}
              <div className="p-3.5 rounded-xl bg-amber-50/80 border border-amber-200 space-y-2">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={protectInProgress}
                    onChange={(e) => setProtectInProgress(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded text-emerald-700 focus:ring-emerald-500 cursor-pointer"
                  />
                  <div className="space-y-0.5">
                    <span className="font-bold text-amber-950 block">
                      Lindungi permohonan yang masih dalam proses (Baru / Verifikasi / Telaah / Revisi)
                    </span>
                    <span className="text-[11px] text-amber-900 leading-relaxed block">
                      {protectInProgress ? (
                        protectedCount > 0 ? (
                          <>
                            Sebanyak <strong>{protectedCount} permohonan</strong> yang belum selesai akan tetap dipertahankan. Hapus centang di atas jika Anda ingin ikut menghapus seluruh status.
                          </>
                        ) : (
                          'Hanya permohonan berstatus selesai (Disetujui, Dokumen Terbit, atau Ditolak) yang akan dihapus.'
                        )
                      ) : (
                        <strong className="text-rose-800">
                          Semua status termasuk permohonan yang belum selesai pada periode terpilih akan ikut terhapus!
                        </strong>
                      )}
                    </span>
                  </div>
                </label>
              </div>

              {/* 3. Pratinjau Target Penghapusan */}
              <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-slate-900 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-slate-500" />
                    <span>Ringkasan Data yang Akan Dihapus:</span>
                  </span>
                  <span
                    className={`px-2.5 py-0.5 rounded-lg font-extrabold text-[11px] border ${
                      targetSubmissions.length > 0
                        ? 'bg-rose-100 text-rose-900 border-rose-300'
                        : 'bg-slate-200 text-slate-600 border-slate-300'
                    }`}
                  >
                    {targetSubmissions.length} permohonan
                  </span>
                </div>

                {targetSubmissions.length === 0 ? (
                  <p className="text-[11px] text-slate-500 italic">
                    Tidak ada permohonan yang memenuhi kriteria di atas. Coba pilih periode lain atau ubah opsi perlindungan status.
                  </p>
                ) : (
                  <>
                    {targetMonthlyBreakdown.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {targetMonthlyBreakdown.map((b) => (
                          <span
                            key={b.label}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white border border-slate-200 text-[11px] font-semibold text-slate-700"
                          >
                            <span>{b.label}:</span>
                            <strong className="text-rose-700">{b.count}</strong>
                          </span>
                        ))}
                      </div>
                    )}

                    <div className="space-y-1.5 pt-1 border-t border-slate-200/80">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 block">
                        Contoh data yang akan dihapus:
                      </span>
                      <div className="space-y-1 max-h-32 overflow-y-auto pr-1">
                        {targetSubmissions.slice(0, 4).map((sub) => (
                          <div
                            key={sub.id}
                            className="flex items-center justify-between gap-2 bg-white px-2.5 py-1.5 rounded-lg border border-slate-200 text-[11px]"
                          >
                            <div className="min-w-0 truncate">
                              <span className="font-mono font-bold text-slate-900 mr-1.5">
                                #{sub.id}
                              </span>
                              <span className="font-semibold text-slate-700">
                                {sub.applicantName || '-'}
                              </span>
                              <span className="text-slate-400 mx-1">•</span>
                              <span className="text-slate-500 truncate">{sub.serviceTitle}</span>
                            </div>
                            <span className="text-[10px] text-slate-500 whitespace-nowrap flex-shrink-0">
                              {formatIndoDate(sub.submittedAt).replace(' WITA', '')}
                            </span>
                          </div>
                        ))}
                        {targetSubmissions.length > 4 && (
                          <div className="text-[10px] text-slate-500 font-medium pl-1">
                            ...dan {targetSubmissions.length - 4} permohonan lainnya.
                          </div>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>

              {/* Peringatan Penghapusan Permanen */}
              {targetSubmissions.length > 0 && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-900 flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-rose-600 flex-shrink-0 mt-0.5" />
                  <p className="text-[11px] leading-relaxed font-medium">
                    <strong>Perhatian:</strong> Data yang dihapus akan dibersihkan secara permanen dari <strong>perangkat ini, Supabase, dan Cloud Firestore</strong> agar tidak muncul kembali saat sinkronisasi.
                  </p>
                </div>
              )}
            </>
          )}

          {errorMessage && (
            <div className="p-3 rounded-xl bg-rose-100 border border-rose-300 text-rose-900 flex items-center gap-2 text-[11px] font-semibold">
              <ShieldAlert className="w-4 h-4 text-rose-700 flex-shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}
        </div>

        {/* Footer Modal */}
        <div className="p-4 bg-slate-50 border-t border-slate-200 rounded-b-2xl flex items-center justify-end gap-2 sticky bottom-0">
          <button
            type="button"
            onClick={onClose}
            disabled={isDeleting}
            className="px-4 py-2 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 font-semibold text-xs transition-colors cursor-pointer disabled:opacity-50"
          >
            Batal
          </button>
          <button
            type="button"
            onClick={handleConfirmDelete}
            disabled={isDeleting || targetSubmissions.length === 0}
            className="px-4 py-2 rounded-lg bg-rose-700 hover:bg-rose-800 disabled:bg-slate-300 disabled:text-slate-500 text-white font-bold text-xs flex items-center gap-1.5 transition-colors shadow-xs cursor-pointer disabled:cursor-not-allowed"
          >
            {isDeleting ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>Menghapus {targetSubmissions.length} data...</span>
              </>
            ) : (
              <>
                <Trash2 className="w-3.5 h-3.5" />
                <span>Hapus {targetSubmissions.length} Permohonan</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

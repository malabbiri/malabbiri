import { SubmissionRecord, SurveyRecord, UploadedFileInfo } from '../types';
import { getSupabaseClient, getSupabaseBucketName, isSupabaseConfigured } from '../lib/supabase';

interface SupabaseSubmissionRow {
  id: string;
  service_id: number;
  service_title: string;
  applicant_name: string;
  phone: string;
  email: string | null;
  address: string;
  institution_name: string | null;
  district: string | null;
  submitted_at: string;
  status: string;
  status_history: any[];
  form_data: Record<string, any>;
  files: UploadedFileInfo[];
  file_urls: string | null;
  checklist_confirmed: string[] | null;
  officer_notes: string | null;
  verification_code: string;
  epai_grade: string | null;
  updated_at?: string;
}

interface SupabaseSurveyRow {
  id: string;
  submission_id: string | null;
  applicant_name: string;
  service_title: string;
  overall_rating: number;
  ratings: SurveyRecord['ratings'];
  feedback: string;
  created_at: string;
}

function stripHeavyDataUrlsFromFiles(files: UploadedFileInfo[] = []): UploadedFileInfo[] {
  return files.map((f) => {
    const copy = { ...f };
    // Jangan simpan payload base64 besar ke JSONB PostgreSQL karena file fisik sudah ada di Storage Bucket / Drive / Chunks
    const hasCloudRef = Boolean(copy.supabaseStorageUrl || copy.googleDriveViewUrl || copy.cloudStorageUrl || copy.fileChunkId);
    if (copy.dataUrl && (hasCloudRef || copy.dataUrl.length > 250000)) {
      delete copy.dataUrl;
    }
    return copy;
  });
}

export function mapSubmissionToSupabaseRow(sub: SubmissionRecord): SupabaseSubmissionRow {
  return {
    id: sub.id,
    service_id: Number(sub.serviceId) || 1,
    service_title: sub.serviceTitle || 'Layanan Bimas Islam',
    applicant_name: sub.applicantName || '-',
    phone: sub.phone || '-',
    email: sub.email || null,
    address: sub.address || 'Kabupaten Gowa',
    institution_name: sub.institutionName || null,
    district: sub.district || null,
    submitted_at: sub.submittedAt || new Date().toISOString(),
    status: sub.status || 'SUBMITTED',
    status_history: Array.isArray(sub.statusHistory) ? sub.statusHistory : [],
    form_data: sub.formData || {},
    files: stripHeavyDataUrlsFromFiles(Array.isArray(sub.files) ? sub.files : []),
    file_urls: sub.fileUrls || null,
    checklist_confirmed: Array.isArray(sub.checklistConfirmed) ? sub.checklistConfirmed : null,
    officer_notes: sub.officerNotes || null,
    verification_code: sub.verificationCode || '',
    epai_grade: sub.epaiGrade || null,
    updated_at: new Date().toISOString()
  };
}

export function mapSupabaseRowToSubmission(row: SupabaseSubmissionRow): SubmissionRecord {
  return {
    id: row.id,
    serviceId: row.service_id,
    serviceTitle: row.service_title,
    applicantName: row.applicant_name,
    phone: row.phone,
    email: row.email || undefined,
    address: row.address,
    institutionName: row.institution_name || undefined,
    district: row.district || undefined,
    submittedAt: row.submitted_at,
    status: row.status as SubmissionRecord['status'],
    statusHistory: Array.isArray(row.status_history) ? row.status_history : [],
    formData: row.form_data || {},
    files: Array.isArray(row.files) ? row.files : [],
    fileUrls: row.file_urls || undefined,
    checklistConfirmed: Array.isArray(row.checklist_confirmed) ? row.checklist_confirmed : undefined,
    officerNotes: row.officer_notes || undefined,
    verificationCode: row.verification_code || '',
    epaiGrade: row.epai_grade || undefined
  };
}

export function mapSurveyToSupabaseRow(survey: SurveyRecord): SupabaseSurveyRow {
  return {
    id: survey.id,
    submission_id: survey.submissionId || null,
    applicant_name: survey.applicantName,
    service_title: survey.serviceTitle,
    overall_rating: Number(survey.overallRating) || 5,
    ratings: survey.ratings,
    feedback: survey.feedback || '',
    created_at: survey.createdAt || new Date().toISOString()
  };
}

export function mapSupabaseRowToSurvey(row: SupabaseSurveyRow): SurveyRecord {
  return {
    id: row.id,
    submissionId: row.submission_id || undefined,
    applicantName: row.applicant_name,
    serviceTitle: row.service_title,
    overallRating: row.overall_rating,
    ratings: row.ratings,
    feedback: row.feedback || '',
    createdAt: row.created_at
  };
}

/**
 * Mengunggah berkas asli langsung ke Supabase Storage Bucket (`malabbiri-files`)
 * Kecepatan tinggi tanpa perlu pemecahan chunk atau popup OAuth.
 */
export async function uploadFileToSupabaseStorage(
  rawFileOrBlob: Blob | File,
  submissionId: string,
  fileName: string,
  fieldName: string
): Promise<{ publicUrl: string; storagePath: string } | null> {
  const client = getSupabaseClient();
  if (!client) return null;

  const bucket = getSupabaseBucketName();
  const cleanFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const storagePath = `submissions/${submissionId}/${fieldName}_${Date.now()}_${cleanFileName}`;
  const contentType = (rawFileOrBlob as File).type || 'application/octet-stream';

  const { error } = await client.storage
    .from(bucket)
    .upload(storagePath, rawFileOrBlob, {
      contentType,
      upsert: true,
      cacheControl: '3600'
    });

  if (error) {
    throw new Error(`Supabase Storage upload error: ${error.message}`);
  }

  const { data: urlData } = client.storage
    .from(bucket)
    .getPublicUrl(storagePath);

  if (!urlData?.publicUrl) {
    throw new Error('Gagal mendapatkan Public URL dari Supabase Storage.');
  }

  return {
    publicUrl: urlData.publicUrl,
    storagePath
  };
}

export async function upsertSubmissionToSupabase(submission: SubmissionRecord): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const row = mapSubmissionToSupabaseRow(submission);
    const { error } = await client
      .from('submissions')
      .upsert(row, { onConflict: 'id' });

    if (error) {
      console.warn('Supabase submission upsert notice:', error.message);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('Supabase submission upsert exception:', err);
    return false;
  }
}

export async function upsertSubmissionsBatchToSupabase(
  list: SubmissionRecord[]
): Promise<{ synced: number; failed: number; errorMessage?: string }> {
  const client = getSupabaseClient();
  if (!client || !list || list.length === 0) return { synced: 0, failed: 0 };

  let synced = 0;
  let failed = 0;
  let firstErrorMessage: string | undefined;
  const chunkSize = 50;

  for (let i = 0; i < list.length; i += chunkSize) {
    const rawSlice = list.slice(i, i + chunkSize);
    const slice = rawSlice.map(mapSubmissionToSupabaseRow);
    try {
      const { error } = await client
        .from('submissions')
        .upsert(slice, { onConflict: 'id' });
      if (error) {
        if (!firstErrorMessage) {
          firstErrorMessage = error.code ? `[${error.code}] ${error.message}` : error.message;
        }
        console.warn('Supabase batch upsert notice:', error.code, error.message);

        // Jika error bukan masalah izin tabel / tabel belum ada, coba kirim satu per satu agar 1 baris bermasalah tidak menggagalkan 49 baris lainnya
        const isFatalSchemaOrPerm =
          error.code === '42501' ||
          error.code === '42P01' ||
          error.code === 'PGRST205' ||
          (error.message || '').toLowerCase().includes('permission denied');

        if (isFatalSchemaOrPerm) {
          failed += slice.length;
        } else {
          for (const singleRow of slice) {
            try {
              const { error: singleErr } = await client
                .from('submissions')
                .upsert(singleRow, { onConflict: 'id' });
              if (singleErr) {
                failed += 1;
                if (!firstErrorMessage) {
                  firstErrorMessage = singleErr.code ? `[${singleErr.code}] ${singleErr.message}` : singleErr.message;
                }
              } else {
                synced += 1;
              }
            } catch (singleEx: any) {
              failed += 1;
              if (!firstErrorMessage && singleEx?.message) {
                firstErrorMessage = singleEx.message;
              }
            }
          }
        }
      } else {
        synced += slice.length;
      }
    } catch (err: any) {
      if (!firstErrorMessage && err?.message) {
        firstErrorMessage = err.message;
      }
      failed += slice.length;
    }
  }

  return { synced, failed, errorMessage: firstErrorMessage };
}

export async function fetchSubmissionsFromSupabase(): Promise<SubmissionRecord[]> {
  const client = getSupabaseClient();
  if (!client) return [];

  try {
    const { data, error } = await client
      .from('submissions')
      .select('*')
      .order('submitted_at', { ascending: false })
      .limit(2000);

    if (error || !Array.isArray(data)) {
      if (error) console.warn('Supabase fetch submissions notice:', error.message);
      return [];
    }

    return data.map((r) => mapSupabaseRowToSubmission(r as SupabaseSubmissionRow));
  } catch (err) {
    console.warn('Supabase fetch submissions exception:', err);
    return [];
  }
}

export async function deleteSubmissionFromSupabase(id: string): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client) return false;
  try {
    const { error } = await client.from('submissions').delete().eq('id', id);
    return !error;
  } catch {
    return false;
  }
}

export async function deleteSubmissionsBatchFromSupabase(ids: string[]): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client || ids.length === 0) return false;
  let allOk = true;
  const chunkSize = 100;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const slice = ids.slice(i, i + chunkSize);
    try {
      const { error } = await client.from('submissions').delete().in('id', slice);
      if (error) {
        console.warn('Supabase batch delete notice:', error.message);
        allOk = false;
      }
    } catch (err) {
      console.warn('Supabase batch delete exception:', err);
      allOk = false;
    }
  }
  return allOk;
}

export async function deleteFilesFromSupabaseStorage(paths: string[]): Promise<void> {
  const client = getSupabaseClient();
  const cleanPaths = Array.from(new Set((paths || []).filter((p) => typeof p === 'string' && p.trim().length > 0)));
  if (!client || cleanPaths.length === 0) return;

  const bucket = getSupabaseBucketName();
  const chunkSize = 100;
  for (let i = 0; i < cleanPaths.length; i += chunkSize) {
    const slice = cleanPaths.slice(i, i + chunkSize);
    try {
      await client.storage.from(bucket).remove(slice);
    } catch (err) {
      console.warn('Supabase storage batch delete notice:', err);
    }
  }
}

export async function upsertSurveyToSupabase(survey: SurveyRecord): Promise<boolean> {
  const client = getSupabaseClient();
  if (!client) return false;

  try {
    const row = mapSurveyToSupabaseRow(survey);
    const { error } = await client
      .from('surveys')
      .upsert(row, { onConflict: 'id' });
    return !error;
  } catch {
    return false;
  }
}

export async function fetchSurveysFromSupabase(): Promise<SurveyRecord[]> {
  const client = getSupabaseClient();
  if (!client) return [];

  try {
    const { data, error } = await client
      .from('surveys')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(500);

    if (error || !Array.isArray(data)) return [];
    return data.map((r) => mapSupabaseRowToSurvey(r as SupabaseSurveyRow));
  } catch {
    return [];
  }
}

/**
 * Langganan Real-time Supabase Postgres Changes untuk sinkronisasi instan antar perangkat
 */
export function subscribeToSupabaseRealtime(
  onSubmissionsEvent: () => void,
  onSurveysEvent: () => void
): () => void {
  const client = getSupabaseClient();
  if (!client || !isSupabaseConfigured()) {
    return () => {};
  }

  const channel = client
    .channel('malabbiri-realtime-sync')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'submissions' },
      () => {
        onSubmissionsEvent();
      }
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'surveys' },
      () => {
        onSurveysEvent();
      }
    )
    .subscribe();

  return () => {
    try {
      client.removeChannel(channel);
    } catch {
      // ignore
    }
  };
}

import React, { useState, useEffect } from 'react';
import { 
  Navbar 
} from './components/Navbar';
import { 
  HeroBanner 
} from './components/HeroBanner';
import { 
  ServiceCatalog 
} from './components/ServiceCatalog';
import { 
  ServiceFormModal 
} from './components/ServiceFormModal';
import { 
  TrackingView 
} from './components/TrackingView';
import { 
  VerificationAdmin 
} from './components/VerificationAdmin';
import { 
  OfficerLoginGate 
} from './components/OfficerLoginGate';
import { 
  StatisticsView 
} from './components/StatisticsView';
import { 
  SatisfactionSurveyView 
} from './components/SatisfactionSurveyModal';
import { 
  ContactFooter 
} from './components/ContactFooter';
import { 
  PrintReceiptModal 
} from './components/PrintReceiptModal';
import { PwaInstallPrompt } from './components/PwaInstallPrompt';
import { ErrorBoundary } from './components/ErrorBoundary';
import { 
  ServiceDefinition, 
  SubmissionRecord, 
  SurveyRecord,
  OfficerSession
} from './types';
import { 
  getStoredSubmissions, 
  getStoredSurveys,
  subscribeToSubmissions,
  subscribeToSurveys,
  importOrSyncSubmissions,
  fetchSubmissionsDirectFromCloud
} from './utils/storage';
import { 
  fetchSubmissionsDirectFromGoogleSheet, 
  OFFICE_SPREADSHEET_ID 
} from './utils/googleAppsScript';
import { 
  getOfficerSession, 
  clearOfficerSession 
} from './utils/fileHelper';
import { 
  openHotlineWhatsApp 
} from './utils/whatsapp';
import { MessageCircle } from 'lucide-react';
import { APP_INFO } from './data/services';
import { MobileBottomNav } from './components/MobileBottomNav';

export default function App() {
  const [activeTab, setActiveTab] = useState<'services' | 'tracking' | 'verification' | 'stats' | 'survey'>('services');
  const [submissions, setSubmissions] = useState<SubmissionRecord[]>([]);
  const [surveys, setSurveys] = useState<SurveyRecord[]>([]);

  // Officer Session State (Restricted verification dashboard)
  const [officerSession, setOfficerSession] = useState<OfficerSession | null>(getOfficerSession());

  // Modal states
  const [selectedServiceForForm, setSelectedServiceForForm] = useState<ServiceDefinition | null>(null);
  const [activeReceiptSubmission, setActiveReceiptSubmission] = useState<SubmissionRecord | null>(null);
  const [searchTrackingQuery, setSearchTrackingQuery] = useState<string>('');

  // Toast notice
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage(null);
    }, 4000);
  };

  const loadData = () => {
    setSubmissions(getStoredSubmissions());
    setSurveys(getStoredSurveys());
  };

  useEffect(() => {
    // 1. Muat data instan dari cache lokal
    loadData();

    // 2. Tarik data permohonan terkini langsung dari Cloud (Firestore & Supabase) agar status yang sudah disetujui selalu konsisten
    fetchSubmissionsDirectFromCloud(true).then((latest) => {
      if (latest && latest.length > 0) {
        setSubmissions(latest);
      }
    }).catch(() => {});

    // 3. Sinkronisasi data permohonan dari Google Sheets & Drive kantor di latar belakang
    const lastSheetSync = Number(localStorage.getItem('malabbiri_last_sheet_sync_ts') || '0');
    const isCacheStale = Date.now() - lastSheetSync > 15 * 60 * 1000;
    const currentLocalCount = getStoredSubmissions().length;

    if (isCacheStale || currentLocalCount === 0) {
      fetchSubmissionsDirectFromGoogleSheet(OFFICE_SPREADSHEET_ID).then((res) => {
        if (res.success && Array.isArray(res.data) && res.data.length > 0) {
          importOrSyncSubmissions(res.data).then(() => {
            localStorage.setItem('malabbiri_last_sheet_sync_ts', Date.now().toString());
            loadData();
          }).catch(() => {});
        }
      }).catch(() => {});
    }

    // Real-time Cloud Sync across HP, Laptop, and PC
    const unsubscribeSubmissions = subscribeToSubmissions((latestSubmissions) => {
      setSubmissions(latestSubmissions);
    });

    const unsubscribeSurveys = subscribeToSurveys((latestSurveys) => {
      setSurveys(latestSurveys);
    });

    return () => {
      unsubscribeSubmissions();
      unsubscribeSurveys();
    };
  }, []);

  const handleSearchFromHero = (query: string) => {
    setSearchTrackingQuery(query);
    setActiveTab('tracking');
  };

  const handleSubmissionSuccess = (newSub: SubmissionRecord) => {
    loadData();
    showToast(`Permohonan #${newSub.id} berhasil terdaftar di sistem MALA'BIRI!`);
  };

  const handleSurveySubmitted = () => {
    loadData();
    showToast('Terima kasih! Evaluasi survey IKM Anda telah tercatat.');
  };

  const pendingCount = submissions.filter(s => s.status === 'SUBMITTED' || s.status === 'VERIFYING').length;
  const approvedCount = submissions.filter(s => s.status === 'APPROVED' || s.status === 'COMPLETED').length;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col selection:bg-emerald-500 selection:text-white relative">
      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed top-24 right-6 z-50 p-4 rounded-xl bg-white border border-emerald-300 text-slate-800 text-xs font-semibold shadow-lg flex items-center gap-3 animate-in slide-in-from-top duration-300">
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-ping"></span>
          <span>{toastMessage}</span>
        </div>
      )}

      {/* Main Solid Navigation */}
      <Navbar
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        pendingVerificationCount={pendingCount}
        isOfficerLoggedIn={!!officerSession?.isLoggedIn}
      />

      {/* Main Content Area with bottom padding for mobile dock */}
      <main className="flex-1 pb-20 md:pb-0">
        {activeTab === 'services' && (
          <div>
            <HeroBanner
              onSearchTicket={handleSearchFromHero}
              onOpenServiceCatalog={() => {
                const element = document.getElementById('services-catalog');
                element?.scrollIntoView({ behavior: 'smooth' });
              }}
              totalSubmissions={submissions.length}
              approvedCount={approvedCount}
              recentSubmissions={submissions.slice(0, 2)}
            />

            <ServiceCatalog
              onSelectService={(service) => setSelectedServiceForForm(service)}
            />
          </div>
        )}

        {activeTab === 'tracking' && (
          <TrackingView
            submissions={submissions}
            initialQuery={searchTrackingQuery}
            onOpenReceipt={(sub) => setActiveReceiptSubmission(sub)}
            onSelectServiceTab={() => setActiveTab('services')}
          />
        )}

        {activeTab === 'verification' && (
          <ErrorBoundary
            fallbackMessage="Terjadi kendala saat memuat dashboard verifikasi petugas. Silakan gunakan tombol Segarkan Sesi untuk memulihkan akun."
            onReset={() => {
              setOfficerSession(getOfficerSession());
              loadData();
            }}
          >
            {!officerSession?.isLoggedIn ? (
              <OfficerLoginGate
                onLoginSuccess={(session) => {
                  setOfficerSession(session);
                  showToast(`Selamat datang, ${session?.officer?.name || 'Petugas'}!`);
                }}
                onBackToServices={() => setActiveTab('services')}
              />
            ) : (
              <VerificationAdmin
                submissions={submissions}
                onRefreshSubmissions={loadData}
                onOpenReceipt={(sub) => setActiveReceiptSubmission(sub)}
                officerSession={officerSession}
                onLogout={() => {
                  clearOfficerSession();
                  setOfficerSession(null);
                  showToast('Sesi petugas telah dikunci & berhasil logout.');
                  setActiveTab('services');
                }}
              />
            )}
          </ErrorBoundary>
        )}

        {activeTab === 'stats' && (
          <StatisticsView
            submissions={submissions}
            surveys={surveys}
          />
        )}

        {activeTab === 'survey' && (
          <SatisfactionSurveyView
            surveys={surveys}
            onSurveySubmitted={handleSurveySubmitted}
          />
        )}
      </main>

      {/* Footer with Office Info & Socials */}
      <ContactFooter />

      {/* Floating WhatsApp Hotline Button (Above Mobile Nav on Phones) */}
      <div className="fixed bottom-20 md:bottom-6 right-4 sm:right-6 z-40">
        <button
          onClick={() => openHotlineWhatsApp()}
          className="p-3.5 sm:px-4 sm:py-2.5 rounded-full sm:rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-md flex items-center gap-2 transition-colors active:scale-95 border border-emerald-800 cursor-pointer"
          title={`Hubungi WhatsApp Bimas Islam: ${APP_INFO.phone}`}
        >
          <MessageCircle className="w-5 h-5 fill-current text-white" />
          <span className="hidden sm:inline">WhatsApp Bimas Islam</span>
        </button>
      </div>

      {/* Mobile Bottom Navigation Bar (Dock Khusus Layar HP) */}
      <MobileBottomNav
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        pendingCount={pendingCount}
        isOfficerLoggedIn={!!officerSession?.isLoggedIn}
      />

      {/* Service Dynamic Form Modal */}
      {selectedServiceForForm && (
        <ServiceFormModal
          service={selectedServiceForForm}
          onClose={() => setSelectedServiceForForm(null)}
          onSubmissionSuccess={handleSubmissionSuccess}
          onOpenReceipt={(sub) => {
            setSelectedServiceForForm(null);
            setActiveReceiptSubmission(sub);
          }}
        />
      )}

      {/* Official Print Receipt Modal */}
      {activeReceiptSubmission && (
        <PrintReceiptModal
          submission={activeReceiptSubmission}
          onClose={() => setActiveReceiptSubmission(null)}
        />
      )}

      {/* Mobile PWA Install Prompt for HP / Smartphone */}
      <PwaInstallPrompt />
    </div>
  );
}

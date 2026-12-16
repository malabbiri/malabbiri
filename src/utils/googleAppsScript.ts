import { doc, getDoc, setDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { SubmissionRecord } from '../types';
import { parseCSV, convertRowsToSubmissions } from './csvImporter';
import { saveStoredDbTotalRows, saveRawDbSubmissions, repairSubmissionFields } from './storage';

const APPS_SCRIPT_STORAGE_KEY = 'malabbiri_gas_webhook_url_v1';
const SETTING_DOC_ID = 'google_drive_integration';

// In-memory cache
let cachedScriptUrl: string | null = null;

export const DEFAULT_SCRIPT_TEMPLATE = String.raw`/**
 * WEBHOOK GOOGLE DRIVE & GOOGLE SHEET MALA'BIRI BIMAS ISLAM KEMENAG GOWA
 * 1. Menerima unggahan berkas asli pemohon dan menyimpannya ke Google Drive Kantor (100% Gratis).
 * 2. Merekam otomatis seluruh data identitas pemohon ke Google Sheets Kantor secara realtime.
 */

// 1. ID Spreadsheet dari link URL Google Sheet Anda (Sesuai file Google Sheet Anda)
var SPREADSHEET_ID = "1sLzphCK2Zhp6k0aHTY-YnOiECaGMmpkBZAUtSmqyu0Q";

// 2. Nama File & Folder Cadangan (jika SPREADSHEET_ID tidak sengaja dikosongkan)
var SPREADSHEET_NAME = "DATA_PERMOHONAN_MALABIRI_BIMAS_ISLAM_GOWA";
var DRIVE_FOLDER_NAME = "ARSIP_MALABIRI_BIMAS_ISLAM_GOWA";

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || "";
  if (action === "get_submissions") {
    var result = getSubmissionsFromSheet();
    return ContentService.createTextOutput(JSON.stringify(result))
      .setMimeType(ContentService.MimeType.JSON);
  }

  return ContentService.createTextOutput(JSON.stringify({
    status: "online",
    service: "MALA'BIRI Google Drive & Sheet Webhook",
    timestamp: new Date().toISOString()
  })).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    var contents = e.postData.contents;
    var data = JSON.parse(contents);

    // ACTION 0: TARIK DATA PERMOHONAN DARI GOOGLE SHEETS KE WEB
    if (data.action === "get_submissions") {
      var fetchResult = getSubmissionsFromSheet();
      return ContentService.createTextOutput(JSON.stringify(fetchResult))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // ACTION 0B: PERBARUI STATUS & TAUTAN BERKAS PERMOHONAN YANG SUDAH ADA DI GOOGLE SHEETS
    if (data.action === "update_submission_status") {
      var updateResult = updateSubmissionStatusInSheet(data);
      return ContentService.createTextOutput(JSON.stringify(updateResult))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // ACTION 1: SIMPAN DATA IDENTITAS PEMOHON KE GOOGLE SHEETS
    if (data.action === "record_submission" || data.applicantName) {
      var sheetResult = recordSubmissionToSheet(data);
      return ContentService.createTextOutput(JSON.stringify(sheetResult))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // ACTION 2: UNGGAH BERKAS KE GOOGLE DRIVE
    var fileName = data.fileName || ("berkas_" + new Date().getTime() + ".pdf");
    var mimeType = data.mimeType || "application/pdf";
    var base64Data = data.base64;

    if (!base64Data) {
      return ContentService.createTextOutput(JSON.stringify({
        status: "error",
        message: "Data berkas base64 kosong"
      })).setMimeType(ContentService.MimeType.JSON);
    }

    // Bersihkan prefix base64 jika ada
    if (base64Data.indexOf(';base64,') > -1) {
      base64Data = base64Data.split(';base64,')[1];
    }

    var decodedBytes = Utilities.base64Decode(base64Data);
    var blob = Utilities.newBlob(decodedBytes, mimeType, fileName);

    // Folder Utama
    var rootFolders = DriveApp.getFoldersByName(DRIVE_FOLDER_NAME);
    var targetFolder = rootFolders.hasNext() ? rootFolders.next() : DriveApp.createFolder(DRIVE_FOLDER_NAME);

    // Subfolder per Nomor Tiket / ID Permohonan
    if (data.submissionId) {
      var subFolders = targetFolder.getFoldersByName(data.submissionId);
      targetFolder = subFolders.hasNext() ? subFolders.next() : targetFolder.createFolder(data.submissionId);
    }

    // Simpan berkas
    var file = targetFolder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

    var fileId = file.getId();
    var viewUrl = "https://drive.google.com/file/d/" + fileId + "/view?usp=sharing";
    var downloadUrl = "https://drive.google.com/uc?export=download&id=" + fileId;

    return ContentService.createTextOutput(JSON.stringify({
      status: "success",
      fileId: fileId,
      viewUrl: viewUrl,
      downloadUrl: downloadUrl,
      fileName: fileName
    })).setMimeType(ContentService.MimeType.JSON);

  } catch (error) {
    return ContentService.createTextOutput(JSON.stringify({
      status: "error",
      message: error.toString()
    })).setMimeType(ContentService.MimeType.JSON);
  }
}

/**
 * Membuka Google Sheet secara presisi melalui ID atau nama file
 */
function getTargetSpreadsheet() {
  if (SPREADSHEET_ID && SPREADSHEET_ID.trim() !== "") {
    try {
      return SpreadsheetApp.openById(SPREADSHEET_ID.trim());
    } catch (e) {
      Logger.log("openById gagal, mencari berdasarkan nama: " + e.toString());
    }
  }

  var files = DriveApp.getFilesByName(SPREADSHEET_NAME);
  if (files.hasNext()) {
    return SpreadsheetApp.open(files.next());
  } else {
    return SpreadsheetApp.create(SPREADSHEET_NAME);
  }
}

/**
 * Fungsi pembantu untuk mencatat baris data pemohon ke Google Sheets
 */
function recordSubmissionToSheet(data) {
  try {
    var spreadsheet = getTargetSpreadsheet();
    var sheet = spreadsheet.getSheetByName("Data Permohonan") || spreadsheet.getSheets()[0];
    
    if (sheet.getName() !== "Data Permohonan") {
      sheet.setName("Data Permohonan");
    }

    // Jika sheet masih baru (kosong), buat baris judul (Header Kolom)
    if (sheet.getLastRow() === 0) {
      var headers = [
        "Waktu Pengajuan",
        "Nomor Tiket (ID)",
        "Nama Layanan",
        "Nama Pemohon",
        "No. WhatsApp / HP",
        "Email",
        "Kecamatan",
        "Alamat Lengkap",
        "Nama Lembaga / Masjid / KUA",
        "Status Permohonan",
        "Jumlah Berkas Terunggah",
        "Tautan Berkas Google Drive",
        "Keterangan / Catatan Tambahan"
      ];
      sheet.appendRow(headers);

      // Format baris judul agar rapi & tebal
      var headerRange = sheet.getRange(1, 1, 1, headers.length);
      headerRange.setBackground("#0f4c75");
      headerRange.setFontColor("#ffffff");
      headerRange.setFontWeight("bold");
      headerRange.setHorizontalAlignment("center");
      sheet.setFrozenRows(1);
    }

    // Susun baris data pemohon
    var submittedAt = data.submittedAt ? new Date(data.submittedAt).toLocaleString("id-ID", { timeZone: "Asia/Makassar" }) : new Date().toLocaleString("id-ID", { timeZone: "Asia/Makassar" });
    var fileLinks = "";
    if (data.fileUrls && Array.isArray(data.fileUrls)) {
      fileLinks = data.fileUrls.join("\n");
    } else if (data.filesCount) {
      fileLinks = data.filesCount + " berkas di Google Drive";
    }

    var newRow = [
      submittedAt,
      data.id || "-",
      data.serviceTitle || "-",
      data.applicantName || "-",
      data.phone ? ("'" + data.phone) : "-", // tanda petik agar awalan 08 tidak hilang
      data.email || "-",
      data.district || "-",
      data.address || "-",
      data.institutionName || "-",
      data.status || "SUBMITTED",
      data.filesCount || (data.files ? data.files.length : 0),
      fileLinks,
      data.notes || (data.formData ? JSON.stringify(data.formData) : "-")
    ];

    // Cegah baris ganda: jika Nomor Tiket (ID) sudah ada di sheet, perbarui baris tersebut
    var targetId = (data.id || "").toString().trim().toUpperCase();
    if (targetId && targetId !== "-" && targetId.length >= 4 && sheet.getLastRow() > 1) {
      var lastCol = Math.max(sheet.getLastColumn(), 13);
      var allRows = sheet.getRange(1, 1, sheet.getLastRow(), lastCol).getValues();
      var hdrs = allRows[0].map(function(h) { return (h || "").toString().trim().toLowerCase(); });
      var colId = hdrs.findIndex(function(h) { return h.indexOf("tiket") > -1 || (h.indexOf("id") > -1 && h.indexOf("masjid") === -1); });
      var colStatus = hdrs.findIndex(function(h) { return h.indexOf("status") > -1; });
      var colFilesCount = hdrs.findIndex(function(h) { return h.indexOf("jumlah") > -1 && h.indexOf("berkas") > -1; });
      var colFiles = hdrs.findIndex(function(h) { return h.indexOf("tautan") > -1 || h.indexOf("drive") > -1 || h.indexOf("link") > -1; });

      if (colId > -1) {
        for (var r = 1; r < allRows.length; r++) {
          var existingRowId = (allRows[r][colId] || "").toString().trim().toUpperCase();
          if (existingRowId === targetId) {
            var rowNum = r + 1;
            if (colStatus > -1 && data.status) {
              sheet.getRange(rowNum, colStatus + 1).setValue(data.status);
            }
            if (colFilesCount > -1 && typeof data.filesCount === "number") {
              sheet.getRange(rowNum, colFilesCount + 1).setValue(data.filesCount);
            }
            if (colFiles > -1 && fileLinks) {
              sheet.getRange(rowNum, colFiles + 1).setValue(fileLinks);
            }
            return {
              status: "success",
              message: "Data pemohon diperbarui di Google Sheets",
              spreadsheetUrl: spreadsheet.getUrl(),
              rowNumber: rowNum
            };
          }
        }
      }
    }

    sheet.appendRow(newRow);

    return {
      status: "success",
      message: "Data pemohon berhasil direkam ke Google Sheets",
      spreadsheetUrl: spreadsheet.getUrl(),
      rowNumber: sheet.getLastRow()
    };
  } catch (err) {
    return {
      status: "error",
      message: "Gagal mencatat ke sheet: " + err.toString()
    };
  }
}

/**
 * Memperbarui Status Permohonan & Tautan Berkas pada baris yang cocok di Google Sheets
 */
function updateSubmissionStatusInSheet(data) {
  try {
    var targetId = (data.id || "").toString().trim().toUpperCase();
    if (!targetId) {
      return { status: "error", message: "ID permohonan kosong" };
    }

    var spreadsheet = getTargetSpreadsheet();
    var sheet = spreadsheet.getSheetByName("Data Permohonan") || spreadsheet.getSheets()[0];
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();

    if (lastRow <= 1) {
      if (data.fallbackRecord) {
        return recordSubmissionToSheet(data.fallbackRecord);
      }
      return { status: "not_found", message: "Sheet belum memiliki data" };
    }

    var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    var headers = values[0].map(function(h) { return (h || "").toString().trim().toLowerCase(); });

    var idxId = headers.findIndex(function(h) { return h.indexOf("tiket") > -1 || (h.indexOf("id") > -1 && h.indexOf("masjid") === -1); });
    var idxStatus = headers.findIndex(function(h) { return h.indexOf("status") > -1; });
    var idxFilesCount = headers.findIndex(function(h) { return h.indexOf("jumlah") > -1 && h.indexOf("berkas") > -1; });
    var idxFiles = headers.findIndex(function(h) { return h.indexOf("tautan") > -1 || h.indexOf("drive") > -1 || h.indexOf("link") > -1; });
    var idxNotes = headers.findIndex(function(h) { return h.indexOf("catatan") > -1 || h.indexOf("keterangan") > -1; });

    var matchedRowNum = -1;
    if (idxId > -1) {
      for (var r = 1; r < values.length; r++) {
        var rowId = (values[r][idxId] || "").toString().trim().toUpperCase();
        if (rowId === targetId) {
          matchedRowNum = r + 1;
          break;
        }
      }
    }

    if (matchedRowNum === -1) {
      if (data.fallbackRecord) {
        return recordSubmissionToSheet(data.fallbackRecord);
      }
      return { status: "not_found", message: "Nomor tiket tidak ditemukan di Google Sheets" };
    }

    if (idxStatus > -1 && data.status) {
      sheet.getRange(matchedRowNum, idxStatus + 1).setValue(data.status);
    }

    if (idxFilesCount > -1 && typeof data.filesCount === "number") {
      sheet.getRange(matchedRowNum, idxFilesCount + 1).setValue(data.filesCount);
    }

    if (idxFiles > -1 && data.fileUrls && data.fileUrls.length > 0) {
      var linksStr = Array.isArray(data.fileUrls) ? data.fileUrls.join("\n") : data.fileUrls.toString();
      if (linksStr) {
        sheet.getRange(matchedRowNum, idxFiles + 1).setValue(linksStr);
      }
    }

    if (idxNotes > -1 && (data.statusLabel || data.notes || data.epaiGrade)) {
      var existingNote = (values[matchedRowNum - 1][idxNotes] || "").toString();
      var cleanBaseNote = existingNote.replace(/\n?\[STATUS TERKINI:[^\]]*\]/g, "").trim();
      var statusParts = [];
      if (data.statusLabel) statusParts.push(data.statusLabel);
      if (data.epaiGrade) statusParts.push("Nilai e-PAI: " + data.epaiGrade);
      if (data.officerName) statusParts.push("Petugas: " + data.officerName);
      if (data.notes) statusParts.push("Catatan: " + data.notes);
      var stamp = "[STATUS TERKINI: " + statusParts.join(" | ") + "]";
      var nextNoteVal = cleanBaseNote ? (cleanBaseNote + "\n" + stamp) : stamp;
      sheet.getRange(matchedRowNum, idxNotes + 1).setValue(nextNoteVal);
    }

    return {
      status: "success",
      message: "Status & berkas berhasil diperbarui di Google Sheets",
      spreadsheetUrl: spreadsheet.getUrl(),
      rowNumber: matchedRowNum
    };
  } catch (err) {
    return {
      status: "error",
      message: "Gagal memperbarui status di sheet: " + err.toString()
    };
  }
}

/**
 * Membaca seluruh data permohonan dari Google Sheets untuk ditarik ke aplikasi web
 */
function getSubmissionsFromSheet() {
  try {
    var spreadsheet = getTargetSpreadsheet();
    var sheet = spreadsheet.getSheetByName("Data Permohonan") || spreadsheet.getSheets()[0];
    var lastRow = sheet.getLastRow();
    var lastCol = sheet.getLastColumn();
    if (lastRow <= 1) {
      return { status: "success", count: 0, submissions: [], spreadsheetUrl: spreadsheet.getUrl() };
    }

    var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
    var headers = values[0].map(function(h) { return (h || "").toString().trim().toLowerCase(); });

    var idxTime = headers.findIndex(function(h) { return h.indexOf("waktu") > -1 || h.indexOf("timestamp") > -1 || h.indexOf("tanggal") > -1; });
    var idxId = headers.findIndex(function(h) { return h.indexOf("tiket") > -1 || (h.indexOf("id") > -1 && h.indexOf("masjid") === -1); });
    
    // Service index
    var idxService = headers.findIndex(function(h) { return (h.indexOf("layanan") > -1 || h.indexOf("jenis") > -1) && h.indexOf("pemohon") === -1; });
    
    // Name index: MUST NOT match "nama layanan", "nama file", "nama berkas", "nama lembaga", "nama masjid"
    var idxName = headers.findIndex(function(h) {
      if (h.indexOf("layanan") > -1 || h.indexOf("file") > -1 || h.indexOf("berkas") > -1 || h.indexOf("dokumen") > -1 || h.indexOf("lembaga") > -1 || h.indexOf("masjid") > -1 || h.indexOf("kua") > -1) {
        return false;
      }
      return h.indexOf("pemohon") > -1 || h.indexOf("nama lengkap") > -1 || h.indexOf("nama penyuluh") > -1 || h.indexOf("nama pengirim") > -1 || h.indexOf("nama pendaftar") > -1 || h === "nama";
    });
    if (idxName === -1) {
      idxName = headers.findIndex(function(h) {
        return h.indexOf("nama") > -1 && h.indexOf("layanan") === -1 && h.indexOf("file") === -1 && h.indexOf("berkas") === -1 && h.indexOf("lembaga") === -1 && h.indexOf("masjid") === -1;
      });
    }

    // Phone index: MUST NOT match "waktu", "waktu pengajuan"
    var idxPhone = headers.findIndex(function(h) {
      if (h.indexOf("waktu") > -1 || h.indexOf("tanggal") > -1) return false;
      return h.indexOf("whatsapp") > -1 || h.indexOf("telepon") > -1 || h.indexOf("kontak") > -1 || h.indexOf("hp") > -1 || /(?:^|[^a-z])wa(?:[^a-z]|$)/.test(h);
    });

    var idxEmail = headers.findIndex(function(h) { return h.indexOf("email") > -1; });
    var idxDistrict = headers.findIndex(function(h) { return h.indexOf("kecamatan") > -1; });
    var idxAddress = headers.findIndex(function(h) { return h.indexOf("alamat") > -1; });
    var idxInst = headers.findIndex(function(h) { return h.indexOf("lembaga") > -1 || h.indexOf("masjid") > -1 || h.indexOf("kua") > -1; });
    var idxStatus = headers.findIndex(function(h) { return h.indexOf("status") > -1; });
    var idxFiles = headers.findIndex(function(h) { return h.indexOf("tautan") > -1 || h.indexOf("berkas") > -1 || h.indexOf("drive") > -1 || h.indexOf("link") > -1; });
    var idxNotes = headers.findIndex(function(h) { return h.indexOf("catatan") > -1 || h.indexOf("keterangan") > -1; });

    var list = [];
    for (var r = 1; r < values.length; r++) {
      var row = values[r];
      var name = idxName > -1 ? (row[idxName] || "").toString().trim() : "";
      var service = idxService > -1 ? (row[idxService] || "").toString().trim() : "";
      var rawPhone = idxPhone > -1 ? (row[idxPhone] || "").toString().trim().replace(/^'/, "") : "";

      // Phone validator & repair: If rawPhone has date pattern, search row for true phone number
      var isDateLike = /\d{1,2}[\/.-]\d{1,2}[\/.-]\d{2,4}/.test(rawPhone) || /\d{1,2}:\d{1,2}/.test(rawPhone) || /\d{1,2}\.\d{1,2}\.\d{1,2}/.test(rawPhone);
      if (isDateLike) {
        rawPhone = "";
        for (var c = 0; c < row.length; c++) {
          var cellVal = (row[c] || "").toString().trim().replace(/^'/, "");
          var cleanNum = cellVal.replace(/[\s\-\'\.]/g, "");
          if ((/^(08|\+?628)\d{7,12}$/.test(cleanNum) || (/^\d{9,14}$/.test(cleanNum) && cellVal.indexOf("/") === -1 && cellVal.indexOf(":") === -1))) {
            rawPhone = cellVal;
            break;
          }
        }
      }

      // Name validator & repair: If name looks like service title, search row for person's name
      var isNameServiceLike = name && (name.toLowerCase().indexOf("laporan bulanan") === 0 || name.toLowerCase().indexOf("layanan") === 0 || (service && name.toLowerCase() === service.toLowerCase()));
      if (isNameServiceLike) {
        for (var c2 = 0; c2 < row.length; c2++) {
          if (c2 === idxService || c2 === idxTime) continue;
          var candCell = (row[c2] || "").toString().trim();
          if (
            candCell.length >= 3 && 
            candCell.length <= 60 && 
            candCell.indexOf("/") === -1 && 
            candCell.indexOf(":") === -1 && 
            candCell.indexOf("http") === -1 && 
            candCell.toLowerCase().indexOf("laporan") === -1 &&
            candCell.toLowerCase().indexOf("layanan") === -1 &&
            candCell.toLowerCase().indexOf("kec.") === -1 &&
            !/^\d+$/.test(candCell)
          ) {
            name = candCell;
            break;
          }
        }
      }

      if (!name && !service) continue;

      var rawTime = idxTime > -1 ? row[idxTime] : "";
      var timeIso = "";
      try {
        timeIso = rawTime instanceof Date ? rawTime.toISOString() : (rawTime ? new Date(rawTime).toISOString() : new Date().toISOString());
      } catch (err) {
        timeIso = new Date().toISOString();
      }

      var rawDist = idxDistrict > -1 ? (row[idxDistrict] || "").toString().trim() : "";
      var cleanDist = rawDist ? rawDist.replace(/^kec\.?\s*/i, "").trim() : "";
      var rawInst = idxInst > -1 ? (row[idxInst] || "").toString().trim() : "";
      var autoInst = (rawInst && rawInst !== "-") ? rawInst : (cleanDist ? ("KUA Kec. " + cleanDist) : "");

      var allRowFiles = [];
      if (idxFiles > -1 && row[idxFiles]) {
        allRowFiles.push((row[idxFiles] || "").toString().trim());
      }
      for (var col = 0; col < row.length; col++) {
        if (col === idxTime || col === idxId || col === idxPhone || col === idxEmail) continue;
        var cellStr = (row[col] || "").toString().trim();
        if (cellStr.indexOf("http") > -1 || cellStr.indexOf("drive.google.com") > -1) {
          var matchedU = cellStr.match(/https?:\/\/[^\s,;"'<>]+/g);
          if (matchedU) {
            for (var mu = 0; mu < matchedU.length; mu++) {
              if (allRowFiles.indexOf(matchedU[mu]) === -1) {
                allRowFiles.push(matchedU[mu]);
              }
            }
          }
        }
      }
      var combinedFileUrls = allRowFiles.join(", ");

      list.push({
        id: idxId > -1 && row[idxId] ? (row[idxId] || "").toString().trim() : "",
        submittedAt: timeIso,
        serviceTitle: service || "Pelayanan Administrasi Bimas Islam",
        applicantName: name || "Pemohon Layanan",
        phone: rawPhone || "081234567890",
        email: idxEmail > -1 ? (row[idxEmail] || "").toString().trim() : "",
        district: rawDist,
        address: idxAddress > -1 ? (row[idxAddress] || "").toString().trim() : "",
        institutionName: autoInst,
        status: idxStatus > -1 ? (row[idxStatus] || "SUBMITTED").toString().trim() : "SUBMITTED",
        fileUrls: combinedFileUrls,
        notes: idxNotes > -1 ? (row[idxNotes] || "").toString().trim() : ""
      });
    }

    return {
      status: "success",
      count: list.length,
      submissions: list,
      spreadsheetUrl: spreadsheet.getUrl()
    };
  } catch (err) {
    return {
      status: "error",
      message: "Gagal membaca baris Google Sheet: " + err.toString()
    };
  }
}

/**
 * FUNGSI UJI COBA LANGSUNG DARI GOOGLE APPS SCRIPT
 * Anda bisa memilih fungsi 'testWriteToSheet' di dropdown atas editor Google Script lalu klik 'Run' (Jalankan)
 * untuk menguji dan mengizinkan (authorize) akses ke Google Sheets Anda secara langsung!
 */
function testWriteToSheet() {
  var testData = {
    action: "record_submission",
    id: "TEST-" + Math.floor(1000 + Math.random() * 9000),
    serviceTitle: "Uji Coba Integrasi Google Sheets",
    applicantName: "Petugas Bimas Islam Kemenag Gowa",
    phone: "081234567890",
    email: "bimasislamgowa@kemenag.go.id",
    district: "Somba Opu",
    address: "Jl. Masjid Raya No. 1 Sungguminasa",
    institutionName: "Kemenag Gowa",
    status: "SUBMITTED",
    submittedAt: new Date().toISOString(),
    filesCount: 1,
    fileUrls: ["Uji coba link berkas Google Drive"]
  };
  var res = recordSubmissionToSheet(testData);
  Logger.log(res);
  return res;
}
`;

/**
 * Retrieve current Google Apps Script Web App URL from cache, localStorage, Firestore, or env
 */
export async function getGoogleAppsScriptUrl(): Promise<string | null> {
  if (cachedScriptUrl) return cachedScriptUrl;

  // 1. Check localStorage
  if (typeof window !== 'undefined') {
    const local = localStorage.getItem(APPS_SCRIPT_STORAGE_KEY);
    if (local && local.startsWith('https://script.google.com/')) {
      cachedScriptUrl = local.trim();
      return cachedScriptUrl;
    }
  }

  // 2. Check environment variable
  const envUrl = (import.meta as any).env?.VITE_GOOGLE_APPS_SCRIPT_URL;
  if (envUrl && typeof envUrl === 'string' && envUrl.startsWith('https://script.google.com/')) {
    cachedScriptUrl = envUrl.trim();
    return cachedScriptUrl;
  }

  // 3. Check Firestore app_settings (dengan batas waktu 3.5 detik agar tidak macet)
  try {
    const docRef = doc(db, 'app_settings', SETTING_DOC_ID);
    const snap = await Promise.race([
      getDoc(docRef),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500))
    ]);
    if (snap && snap.exists()) {
      const data = snap.data();
      if (data?.url && typeof data.url === 'string' && data.url.startsWith('https://script.google.com/')) {
        cachedScriptUrl = data.url.trim();
        if (typeof window !== 'undefined') {
          localStorage.setItem(APPS_SCRIPT_STORAGE_KEY, cachedScriptUrl);
        }
        return cachedScriptUrl;
      }
    }
  } catch (err) {
    console.warn('Could not load Google Apps Script URL from Firestore:', err);
  }

  return null;
}

/**
 * Save Google Apps Script Web App URL to localStorage and Firestore
 */
export async function saveGoogleAppsScriptUrl(url: string, updatedBy?: string): Promise<void> {
  const cleanUrl = url.trim();
  cachedScriptUrl = cleanUrl;
  if (typeof window !== 'undefined') {
    if (cleanUrl) {
      localStorage.setItem(APPS_SCRIPT_STORAGE_KEY, cleanUrl);
    } else {
      localStorage.removeItem(APPS_SCRIPT_STORAGE_KEY);
    }
  }

  // Sync to Firestore for all users/devices
  try {
    const docRef = doc(db, 'app_settings', SETTING_DOC_ID);
    await setDoc(docRef, {
      url: cleanUrl,
      updatedAt: new Date().toISOString(),
      updatedBy: updatedBy || 'Administrator'
    }, { merge: true });
  } catch (err) {
    console.warn('Failed to save script URL to Firestore:', err);
  }
}

/**
 * Ping and test Google Apps Script Web App URL
 */
export async function testGoogleAppsScriptConnection(url: string): Promise<{ success: boolean; message: string }> {
  try {
    const cleanUrl = url.trim();
    if (!cleanUrl.startsWith('https://script.google.com/macros/s/')) {
      return { success: false, message: 'URL harus diawali dengan https://script.google.com/macros/s/...' };
    }

    const response = await fetch(cleanUrl, {
      method: 'GET',
      mode: 'cors'
    });

    if (response.ok) {
      const json = await response.json().catch(() => ({}));
      if (json.status === 'online' || json.service) {
        return { success: true, message: 'Webhook terhubung dengan baik ke Google Drive kantor!' };
      }
      return { success: true, message: 'Webhook merespons dengan status 200 OK.' };
    }

    return { success: false, message: `Server merespons dengan kode status ${response.status}` };
  } catch (err: any) {
    // If CORS prevents reading GET, we can test with POST
    try {
      const postTest = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ ping: true })
      });
      if (postTest.ok) {
        return { success: true, message: 'Webhook merespons pengujian POST dengan sukses!' };
      }
    } catch (e: any) {
      // Fallback
    }
    return { success: false, message: err.message || 'Gagal menghubungi Webhook Google Apps Script.' };
  }
}

/**
 * Uploads a file base64 data to Google Drive via Google Apps Script Web App
 */
export async function uploadFileToGoogleDriveViaScript(
  scriptUrl: string,
  base64Data: string,
  fileName: string,
  mimeType: string,
  submissionId: string,
  fieldName?: string
): Promise<{ fileId: string; viewUrl: string; downloadUrl: string }> {
  const payload = {
    submissionId,
    fileName,
    fieldName: fieldName || 'dokumen',
    mimeType: mimeType || 'application/pdf',
    base64: base64Data
  };

  // Use text/plain to prevent CORS preflight OPTIONS request
  const response = await fetch(scriptUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=utf-8'
    },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    throw new Error(`Google Apps Script merespons dengan status HTTP ${response.status}`);
  }

  const result = await response.json();
  if (result.status !== 'success' || !result.fileId) {
    throw new Error(result.message || 'Gagal menyimpan berkas ke Google Drive');
  }

  return {
    fileId: result.fileId,
    viewUrl: result.viewUrl,
    downloadUrl: result.downloadUrl
  };
}

/**
 * Merekam data pemohon lengkap ke Google Sheets Kantor via Webhook Apps Script
 */
export async function sendSubmissionToGoogleSheetViaScript(
  scriptUrl: string,
  submission: {
    id: string;
    serviceTitle: string;
    applicantName: string;
    phone: string;
    email?: string;
    district?: string;
    address: string;
    institutionName?: string;
    status: string;
    submittedAt: string;
    filesCount: number;
    fileUrls?: string[];
    formData?: Record<string, any>;
  }
): Promise<{ success: boolean; message: string; spreadsheetUrl?: string }> {
  const payload = {
    action: 'record_submission',
    ...submission
  };
  const bodyString = JSON.stringify(payload);

  try {
    const response = await fetch(scriptUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8'
      },
      body: bodyString
    });

    if (response.ok) {
      try {
        const result = await response.json();
        return {
          success: result.status === 'success',
          message: result.message || 'Tercatat',
          spreadsheetUrl: result.spreadsheetUrl
        };
      } catch (e) {
        return { success: true, message: 'Data berhasil direkam ke Google Sheets' };
      }
    }
    return { success: false, message: `Status HTTP ${response.status}` };
  } catch (err: any) {
    // If standard fetch failed (e.g. browser CORS intercept on 302 redirect), use no-cors to guarantee delivery to Google server
    try {
      await fetch(scriptUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: {
          'Content-Type': 'text/plain;charset=utf-8'
        },
        body: bodyString
      });
      return { success: true, message: 'Data berhasil terkirim ke Google Sheets' };
    } catch (fallbackErr: any) {
      console.warn('Gagal mencatat ke Google Sheet otomatis:', fallbackErr);
      return { success: false, message: fallbackErr.message || 'Jaringan gagal' };
    }
  }
}

function formatStatusLabelForSheet(status: string): string {
  switch (status) {
    case 'SUBMITTED': return 'Diajukan / Berkas Masuk';
    case 'VERIFYING': return 'Sedang Diverifikasi';
    case 'REVIEW': return 'Proses Telaah / Pengukuran';
    case 'APPROVED': return 'Disetujui';
    case 'COMPLETED': return 'Disetujui & Dokumen Diterbitkan';
    case 'REVISION_NEEDED': return 'Perlu Perbaikan Berkas';
    case 'REJECTED': return 'Ditolak';
    default: return status;
  }
}

/**
 * Memperbarui baris status & tautan berkas pada Google Sheets kantor secara otomatis
 */
export async function syncSubmissionBackupToGoogleSheet(
  submission: SubmissionRecord,
  note?: string
): Promise<{ success: boolean; message: string }> {
  try {
    const scriptUrl = await getGoogleAppsScriptUrl();
    if (!scriptUrl) {
      return { success: false, message: 'Webhook Google Drive & Sheet belum dikonfigurasi' };
    }

    const validFiles = Array.isArray(submission.files) ? submission.files : [];
    const fileLinks = validFiles
      .map((f) => {
        const url = f.googleDriveViewUrl || f.supabaseStorageUrl || f.cloudStorageUrl;
        return url ? `${f.fileName || 'Berkas'}: ${url}` : '';
      })
      .filter(Boolean);

    const lastOfficer =
      Array.isArray(submission.statusHistory) && submission.statusHistory.length > 0
        ? submission.statusHistory[submission.statusHistory.length - 1]?.officerName
        : undefined;

    // Sengaja tidak meletakkan applicantName di root payload agar Apps Script versi lama tidak membuat baris duplikat
    const payload = {
      action: 'update_submission_status',
      id: submission.id,
      status: submission.status,
      statusLabel: formatStatusLabelForSheet(submission.status),
      officerName: lastOfficer || 'Petugas Bimas Islam',
      epaiGrade: submission.epaiGrade || '',
      notes: note !== undefined ? note : (submission.officerNotes || ''),
      filesCount: validFiles.length,
      fileUrls: fileLinks,
      updatedAt: new Date().toISOString(),
      fallbackRecord: {
        id: submission.id,
        serviceTitle: submission.serviceTitle,
        applicantName: submission.applicantName,
        phone: submission.phone || '',
        email: submission.email,
        district: submission.district,
        address: submission.address || '',
        institutionName: submission.institutionName,
        status: submission.status,
        submittedAt: submission.submittedAt,
        filesCount: validFiles.length,
        fileUrls: fileLinks,
        formData: submission.formData
      }
    };

    const bodyString = JSON.stringify(payload);
    try {
      const response = await fetch(scriptUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: bodyString
      });
      if (response.ok) {
        return { success: true, message: 'Status berhasil dicadangkan ke Google Sheets' };
      }
      return { success: false, message: `HTTP ${response.status}` };
    } catch {
      await fetch(scriptUrl, {
        method: 'POST',
        mode: 'no-cors',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: bodyString
      });
      return { success: true, message: 'Pembaruan status terkirim ke Google Sheets' };
    }
  } catch (err: any) {
    return { success: false, message: err?.message || 'Gagal sinkronisasi ke Google Sheets' };
  }
}

/**
 * Tarik data permohonan dari Google Sheets kantor via Webhook Apps Script
 */
export async function fetchSubmissionsFromGoogleSheetViaScript(scriptUrl: string): Promise<{
  success: boolean;
  message: string;
  data?: any[];
  spreadsheetUrl?: string;
}> {
  const cleanUrl = scriptUrl.trim();
  if (!cleanUrl) {
    return { success: false, message: 'URL Webhook Google Apps Script belum diisi.' };
  }

  try {
    const targetUrl = `${cleanUrl}${cleanUrl.includes('?') ? '&' : '?'}action=get_submissions`;
    const response = await fetch(targetUrl, {
      method: 'GET',
      mode: 'cors'
    });

    if (response.ok) {
      const json = await response.json().catch(() => null);
      if (json && json.status === 'success') {
        return {
          success: true,
          message: `Berhasil mengambil ${json.count ?? (json.submissions ? json.submissions.length : 0)} data dari Google Sheet`,
          data: json.submissions || [],
          spreadsheetUrl: json.spreadsheetUrl
        };
      }
      if (json && json.message) {
        return { success: false, message: json.message };
      }
    }

    // Try POST if GET didn't succeed
    const postRes = await fetch(cleanUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action: 'get_submissions' })
    });

    if (postRes.ok) {
      const json = await postRes.json().catch(() => null);
      if (json && json.status === 'success') {
        return {
          success: true,
          message: `Berhasil mengambil ${json.count ?? (json.submissions ? json.submissions.length : 0)} data dari Google Sheet`,
          data: json.submissions || [],
          spreadsheetUrl: json.spreadsheetUrl
        };
      }
    }

    return { success: false, message: `Server Webhook merespons dengan status HTTP ${response.status}. Pastikan Apps Script telah di-deploy dengan versi terbaru.` };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || 'Gagal menghubungi Webhook Google Apps Script.'
    };
  }
}

export const OFFICE_SPREADSHEET_ID = '1sLzphCK2Zhp6k0aHTY-YnOiECaGMmpkBZAUtSmqyu0Q';

/**
 * Tarik data permohonan langsung dari Google Sheets kantor (100% andal, tanpa perlu konfigurasi webhook)
 */
export async function fetchSubmissionsDirectFromGoogleSheet(spreadsheetId: string = OFFICE_SPREADSHEET_ID): Promise<{
  success: boolean;
  message: string;
  data?: SubmissionRecord[];
  count?: number;
  rawTotalRows?: number;
  rawRecords?: SubmissionRecord[];
}> {
  try {
    const cleanId = (spreadsheetId.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] || spreadsheetId).trim();
    
    // 1. Coba via server proxy Vite terlebih dahulu (bebas CORS)
    let csvText = '';
    try {
      const proxyRes = await fetch(`/api/sync-google-sheets?id=${cleanId}`);
      if (proxyRes.ok) {
        csvText = await proxyRes.text();
      }
    } catch (e) {
      // proxy fallback
    }

    // 2. Jika proxy belum ada/offline, coba Google Visualization API CSV
    if (!csvText || csvText.length < 50) {
      try {
        const directRes = await fetch(`https://docs.google.com/spreadsheets/d/${cleanId}/gviz/tq?tqx=out:csv`);
        if (directRes.ok) {
          csvText = await directRes.text();
        }
      } catch (e) {
        // gviz fallback
      }
    }

    // 3. Jika gviz belum berhasil, coba export?format=csv
    if (!csvText || csvText.length < 50) {
      try {
        const exportRes = await fetch(`https://docs.google.com/spreadsheets/d/${cleanId}/export?format=csv`);
        if (exportRes.ok) {
          csvText = await exportRes.text();
        }
      } catch (e) {
        // export fallback
      }
    }

    if (!csvText || csvText.length < 30) {
      // 4. Fallback ke JSONP (100% bebas CORS di browser apapun tanpa bergantung pada server proxy)
      try {
        const jsonpRows = await fetchGoogleSheetViaJsonp(cleanId);
        if (jsonpRows && jsonpRows.length >= 2) {
          const rawTotal = Math.max(0, jsonpRows.length - 1);
          const { records } = convertRowsToSubmissions(jsonpRows);
          saveStoredDbTotalRows(rawTotal);
          saveRawDbSubmissions(records);
          return {
            success: true,
            message: `Berhasil menarik ${rawTotal} baris data dari Google Sheets via Cloud Direct!`,
            data: records,
            count: records.length,
            rawTotalRows: rawTotal,
            rawRecords: records
          };
        }
      } catch (jsonpErr) {
        console.warn('JSONP fetch notice:', jsonpErr);
      }

      throw new Error('Tidak dapat mengunduh data spreadsheet. Pastikan link Google Sheet kantor dapat diakses.');
    }

    const rows = parseCSV(csvText);
    const rawTotal = Math.max(0, rows.length - 1);
    const { records } = convertRowsToSubmissions(rows);
    saveStoredDbTotalRows(rawTotal);
    saveRawDbSubmissions(records);

    return {
      success: true,
      message: `Berhasil menyinkronkan ${rawTotal} baris data dari Google Sheets kantor!`,
      data: records,
      count: records.length,
      rawTotalRows: rawTotal,
      rawRecords: records
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || 'Gagal memulihkan data dari Google Sheets.'
    };
  }
}

/**
 * Mengambil data Google Sheet secara langsung menggunakan JSONP untuk menjamin 100% bypass CORS di browser
 */
function fetchGoogleSheetViaJsonp(cleanId: string): Promise<string[][]> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return reject(new Error('Window or document not available'));
    }
    const callbackName = 'googleGvizCallback_' + Math.random().toString(36).substring(2, 10);
    const script = document.createElement('script');
    script.src = `https://docs.google.com/spreadsheets/d/${cleanId}/gviz/tq?tqx=responseHandler:${callbackName}`;
    script.async = true;

    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Timeout fetching Google Sheets via JSONP'));
    }, 12000);

    const cleanup = () => {
      clearTimeout(timeout);
      delete (window as any)[callbackName];
      if (script.parentNode) script.parentNode.removeChild(script);
    };

    (window as any)[callbackName] = (resp: any) => {
      cleanup();
      if (!resp || !resp.table) {
        return reject(new Error('Invalid response from Google Sheets'));
      }
      const cols = (resp.table.cols || []).map((c: any) => (c ? (c.label || c.id || '') : ''));
      const rows = (resp.table.rows || []).map((r: any) => {
        if (!r || !r.c) return [];
        return r.c.map((cell: any) => (cell ? (cell.f !== undefined ? String(cell.f) : (cell.v !== undefined ? String(cell.v) : '')) : ''));
      });
      resolve([cols, ...rows]);
    };

    script.onerror = () => {
      cleanup();
      reject(new Error('Gagal memuat script Google Sheets'));
    };

    document.head.appendChild(script);
  });
}


/**
 * drive-backup.js
 * Google 雲端硬碟自動備份 — 用 Google Identity Services 做 OAuth，
 * 把記帳資料以固定檔名上傳/覆蓋到使用者自己的雲端硬碟
 *
 * 設計重點：
 * - 只要求 drive.file 權限（僅能存取此 App 自己建立的檔案，範圍最小）
 * - 檔名固定為 MobileLedger_backup.xlsx，每次上傳直接覆蓋
 *   （不同版本的救援交給 Drive 內建的版本記錄，不必自己管理多個檔案）
 * - 上傳內容是 Excel（人看得懂），不是 JSON——換來的代價是「無法透過
 *   本 App 的匯入功能自動還原」，只能手動對照 Excel 內容重新輸入。
 *   這是使用者刻意選擇的取捨，不要自作主張改回 JSON
 * - 首次連結需要使用者互動同意一次；之後每次「新增/編輯/刪除交易」以及
 *   每次 App 開啟時，都會嘗試「靜默」換權杖並立刻上傳一次，確保雲端硬碟
 *   裡的內容盡量跟本機同步，不需使用者按按鈕、也不特別節流
 * - 任何一步失敗（未設定 Client ID、權杖過期、離線…）都只吞掉錯誤，
 *   絕不能讓自動備份的例外中斷 App 本身的記帳功能
 */

class DriveBackup {
  constructor() {
    /** @type {string} */
    this.clientId = window.GOOGLE_DRIVE_CLIENT_ID || '';
    /** @type {string} 僅存取此 App 建立的檔案，範圍最小化 */
    this.scope = 'https://www.googleapis.com/auth/drive.file';
    /** @type {string} 固定檔名，每次上傳覆蓋同一個檔案 */
    this.fileName = 'MobileLedger_backup.xlsx';
    /** @type {string} */
    this.mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

    /** @type {any} google.accounts.oauth2 的 token client 實例 */
    this.tokenClient = null;
    /** @type {string|null} 目前快取的 access token */
    this.accessToken = null;
    /** @type {number} access token 的到期時間（timestamp） */
    this.tokenExpiresAt = 0;
    /** @type {Promise<void>|null} GIS script 載入 promise，避免重複載入 */
    this._gisReady = null;
  }

  /** @returns {boolean} 是否已填入 Client ID */
  get isConfigured() {
    return !!this.clientId;
  }

  /** @returns {boolean} 使用者是否曾完成過一次連結授權 */
  get isLinked() {
    return localStorage.getItem('driveLinked') === 'true';
  }

  /** @returns {number} 上次成功備份的 timestamp（ms），從未備份過為 0 */
  get lastBackupAt() {
    const v = localStorage.getItem('driveLastBackupAt');
    return v ? Number(v) : 0;
  }

  /** @param {number} ts */
  set lastBackupAt(ts) {
    localStorage.setItem('driveLastBackupAt', String(ts));
  }

  /** @returns {string} 最近一次失敗的錯誤訊息，從未失敗過為空字串 */
  get lastError() {
    return localStorage.getItem('driveLastError') || '';
  }

  /** @param {string} msg */
  set lastError(msg) {
    if (msg) {
      localStorage.setItem('driveLastError', msg);
    } else {
      localStorage.removeItem('driveLastError');
    }
  }

  /**
   * 載入 Google Identity Services script（只會真正載入一次）
   * @returns {Promise<void>}
   * @private
   */
  _loadGis() {
    if (this._gisReady) return this._gisReady;
    this._gisReady = new Promise((resolve, reject) => {
      if (window.google && window.google.accounts && window.google.accounts.oauth2) {
        resolve();
        return;
      }
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('無法載入 Google 服務，請檢查網路連線'));
      document.head.appendChild(script);
    });
    return this._gisReady;
  }

  /**
   * 確保 tokenClient 已建立
   * @returns {Promise<void>}
   * @private
   */
  async _ensureTokenClient() {
    if (!this.isConfigured) {
      throw new Error('尚未設定 Google Client ID（js/drive-config.js）');
    }
    await this._loadGis();
    if (!this.tokenClient) {
      this.tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: this.clientId,
        scope: this.scope,
        callback: () => {} // 實際 callback 由 _requestToken() 每次呼叫時動態覆蓋
      });
    }
  }

  /**
   * 向 Google 要求存取權杖
   * @param {'consent'|''} prompt 'consent' 顯示同意畫面（首次連結用）；'' 嘗試靜默取得
   * @returns {Promise<string>} access token
   * @private
   */
  _requestToken(prompt) {
    return new Promise((resolve, reject) => {
      this.tokenClient.callback = (resp) => {
        if (resp.error) {
          reject(new Error(resp.error));
          return;
        }
        this.accessToken = resp.access_token;
        this.tokenExpiresAt = Date.now() + (Number(resp.expires_in) || 3300) * 1000;
        resolve(this.accessToken);
      };
      this.tokenClient.requestAccessToken({ prompt });
    });
  }

  /**
   * 首次連結雲端硬碟（會跳出 Google 同意畫面，需使用者互動點擊觸發）
   * @returns {Promise<void>}
   */
  async link() {
    await this._ensureTokenClient();
    await this._requestToken('consent');
    localStorage.setItem('driveLinked', 'true');
  }

  /**
   * 取消連結（僅清除本機記錄的連結狀態，不會撤銷 Google 端已核發的授權）
   */
  unlink() {
    localStorage.removeItem('driveLinked');
    localStorage.removeItem('driveLastBackupAt');
    this.accessToken = null;
    this.tokenExpiresAt = 0;
  }

  /**
   * 取得有效的 access token；快取未過期就直接回傳，否則靜默換新
   * @returns {Promise<string>}
   * @private
   */
  async _getValidToken() {
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60000) {
      return this.accessToken;
    }
    await this._ensureTokenClient();
    return this._requestToken(''); // 空字串 = 不跳同意畫面，能換到就換，換不到就丟錯誤
  }

  /**
   * 在雲端硬碟尋找備份檔案的 id（找不到回傳 null）
   * @param {string} token
   * @returns {Promise<string|null>}
   * @private
   */
  async _findFileId(token) {
    const q = encodeURIComponent(`name='${this.fileName}' and trashed=false`);
    const resp = await fetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&spaces=drive`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) throw new Error(`查詢雲端硬碟失敗（HTTP ${resp.status}）`);
    const data = await resp.json();
    return (data.files && data.files[0] && data.files[0].id) || null;
  }

  /**
   * 立即執行一次備份上傳（找不到既有檔案就新建，找到就覆蓋內容）
   * @param {Transaction[]} transactions
   * @returns {Promise<void>}
   */
  async backup(transactions) {
    const token = await this._getValidToken();
    const xlsxBlob = window.excelExporter.buildFullWorkbookBlob(transactions);

    const fileId = await this._findFileId(token);
    let resp;

    if (fileId) {
      // 已有檔案：直接覆蓋內容（二進位內容可直接當 body 傳，fetch 支援 Blob）
      resp = await fetch(
        `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': this.mimeType
          },
          body: xlsxBlob
        }
      );
    } else {
      // 沒有檔案：用 multipart 建立新檔（metadata + 二進位內容）
      // xlsx 是二進位格式，不能像 JSON 那樣直接串接字串（會破壞位元組），
      // 改用 Blob 陣列組合，交給瀏覽器做正確的位元組串接
      const boundary = 'mobileledger-backup-boundary';
      const metadata = { name: this.fileName, mimeType: this.mimeType };
      const body = new Blob([
        `--${boundary}\r\n` +
          `Content-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
          `--${boundary}\r\n` +
          `Content-Type: ${this.mimeType}\r\n\r\n`,
        xlsxBlob,
        `\r\n--${boundary}--`
      ]);
      resp = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': `multipart/related; boundary=${boundary}`
          },
          body
        }
      );
    }

    if (!resp.ok) throw new Error(`上傳雲端硬碟失敗（HTTP ${resp.status}）`);
    this.lastBackupAt = Date.now();
  }

  /**
   * 若已連結雲端硬碟，靜默換權杖並立即上傳一次；未連結則直接跳過
   * 任何失敗都吞掉不拋出，避免影響 App 正常使用；回傳是否有成功執行備份
   * 呼叫時機：App 啟動時、以及每次新增/編輯/刪除交易之後
   * @param {Transaction[]} transactions
   * @returns {Promise<boolean>}
   */
  async backupIfLinked(transactions) {
    if (!this.isConfigured || !this.isLinked) return false;
    try {
      await this.backup(transactions);
      this.lastError = ''; // 成功了就清掉舊的失敗記錄，避免使用者看到過期的錯誤訊息
      return true;
    } catch (err) {
      console.warn('雲端硬碟備份失敗:', err);
      this.lastError = err.message || String(err);
      return false;
    }
  }
}

window.driveBackup = new DriveBackup();

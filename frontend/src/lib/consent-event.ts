/**
 * 完成隱私同意時在 window 派發的事件，同意橫幅、設定頁與同意頁都會送。
 * 獨立成檔，讓全站載入的監聽端不必連帶載入懶載入的橫幅元件。
 */
export const CONSENT_GRANTED_EVENT = "privacy-consent-granted";

# Security Policy

## 回報漏洞

發現安全問題（認證繞過、個資外洩、注入、權限提升等）請**不要**開
公開 issue 或 PR 貼出可利用細節。請透過 GitHub 的
[Private vulnerability reporting](https://github.com/tingyu08/Twitch-monitoring-and-statistics-system/security/advisories/new)
私下回報（repo 的 Security 分頁 → Report a vulnerability），
附上影響範圍、重現步驟與受影響版本（commit hash）。

維護者會先確認並修復，修復上線後再公開說明。回報時請不要存取、
下載或散布不屬於你的使用者資料；驗證影響時用自己的帳號即可。

## 支援範圍

只支援 `main` 最新版本。相依套件漏洞由 CI 的 audit job 與
Dependabot 追蹤；Twurple 因依賴私有成員鎖定確切版本，
升級時須通過 `twurple-private-contract.test.ts` 契約測試。

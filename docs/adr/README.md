# 架構決策紀錄（ADR）

> 現況文件（2026-12-26 建立，第 6 輪審查 ADR，rescore-2 #98）。

重大且難以逆轉的架構／維運決策記在這裡，一篇一個檔案，
編號遞增、不重用。決策被推翻時不要改寫舊篇結論：新增一篇
標明取代關係，舊篇狀態改為「已被 ADR-XXXX 取代」。

每篇至少包含：狀態（已決策／待決策／已被取代）、背景、
決策（或待決選項）、後果。**待使用者拍板的事項只能寫成
「待決策」並列選項，不可寫成已決策**——例如 git 歷史中的
匯出 zip 是否改寫歷史目前未定案（CSP nonce 強制、GDPR 同意
流程、觀看時數單一來源 ADR-0002、LICENSE MIT 已定案，見
`docs/technical/pending-decisions.md` #22、#21、#52、#96），
現況清單見根目錄 `PROJECT-STATUS.md` 待使用者事項。

| 編號 | 標題 | 狀態 |
| ---- | ---- | ---- |
| [0001](./0001-single-instance-manual-migration-deployment.md) | 後端單實例、migration 人工套用、CI 只部署 main 最新提交 | 已決策（既有作法補記） |
| [0002](./0002-watch-time-single-source-pending.md) | 觀看時數單一來源 | 已決策（2026-12-27，B-3 待全量重算後） |

新增 ADR 時同步更新上表。日常修復與審查票號不進 ADR，
見 `CONTRIBUTING.md` 的票號說明與 git log。

# Threebot Translation Glossary & Style Guide

Authoritative reference for translating `shared/i18n/en.mts` into Threebot's 7 non-English locales (`es`, `pt-BR`, `fr`, `de`, `ja`, `zh-CN`, `ko`).

## 1. Brand & Technical Terms — Never Translate

Keep these exact spellings and capitalization in every language:

| Term | Rule |
|---|---|
| `Threebot` | Product name. Always exact spelling, never translated or pluralized. |
| `T3 Code` / `T3` | Local agent runtime. Never translate (`T3 Code` stays `T3 Code`). |
| `Petdex` | Animated sprite avatar catalog. Keep as `Petdex`. |
| `Tailscale` | Private networking service (`tailnet` may stay `tailnet` or be adapted naturally if clear). |
| `Cloudflare` / `Cloudflare Access` | Tunnel & Access provider. Keep exact name. |
| `MCP` | Model Context Protocol. Keep `MCP` verbatim (translate surrounding words like "servers"). |
| `OpenAI`, `Gemini`, `Claude`, `Codex`, `Antigravity` | Provider / model names. Keep verbatim. |
| `Executor` | App-connection runtime name (`Executor`). Keep verbatim when naming the service. |
| `noVNC`, `CSV`, `JSON`, `ZIP`, `HTTPS`, `API`, `URL`, `QR`, `ID` | Technical formats/acronyms. Keep uppercase as in English. |
| `/clear`, `t3 pair`, `update.log`, `AGENTS.md`, `BOT_PASSWORD`, `TAILNET_PORT`, `DO_NOT_TRACK`, `THREEBOT_TELEMETRY=0`, `trycloudflare.com` | Commands, filenames, env vars, domains. Keep verbatim. |

## 2. Core Product Terms

Stay consistent across every screen in your locale:

| English Term | Meaning in Threebot | Guidance |
|---|---|---|
| **Bot** | A persistent personal AI agent with its own workspace, memory, and routines. | Keep `Bot` capitalized in Latin-script languages (`Bot` / `Bots` in `es`, `pt-BR`, `fr`, `de`); in CJK use `Bot` (or `ボット` / `机器人` / `봇` consistently — pick ONE form per locale and use it everywhere; `Bot` is strongly preferred in technical UI or the canonical table below). |
| **Room** | A shared conversation with 2–8 Bots. | Translate naturally (`Sala` in `es`/`pt-BR`, `Salon` in `fr`, `Raum` in `de`, `ルーム` in `ja`, `房间` in `zh-CN`, `룸` in `ko`). |
| **Routine** | A recurring scheduled task run by a Bot. | Translate naturally (`Rutina` in `es`, `Rotina` in `pt-BR`, `Routine` in `fr`/`de`, `ルーティン` in `ja`, `例程` in `zh-CN`, `루틴` in `ko`). |
| **Vault** | Encrypted store for logins and contact info that Bots can fill without reading secrets. | Translate or keep consistent (`Bóveda` in `es`, `Cofre` in `pt-BR`, `Coffre` in `fr`, `Tresor` in `de`, `Vault` in `ja`, `保险库` in `zh-CN`, `보관함` in `ko`). |
| **Needs You** (`Needs you`) | Priority inbox filter showing approvals, questions, and failures waiting on the user. | Keep warm and action-oriented (`Te necesita` in `es`, `Precisa de você` in `pt-BR`, `Vous attend` in `fr`, `Braucht dich` in `de`, `要対応` in `ja`, `需要你处理` in `zh-CN`, `확인이 필요해요` / `확인 필요` in `ko`). |
| **Skills** | Reusable agent slash commands / capabilities discovered from providers or workspaces. | Translate naturally (`Habilidades` or `Skills` in `es`/`pt-BR`, `Compétences` in `fr`, `Skills` in `de`, `スキル` in `ja`, `技能` in `zh-CN`, `스킬` in `ko`). |
| **Labs** | Experimental / opt-in features settings section. | Keep short (`Labs` in `es`/`pt-BR`/`fr`/`de`/`ja`, `实验室` in `zh-CN`, `실험실` in `ko`). |
| **Taint Guard** | Prompt-injection defense for untrusted external content. | Keep `Taint Guard` verbatim (or pair with a clear localized description). |
| **Threebot Request Seal** | Cryptographic proof that a request card came from the user's own gateway. | Keep `Threebot` verbatim; translate "Request Seal" clearly. |
| **Auto-review** | Permission mode where provider approval checks guard actions. | Translate clearly (`Revisión automática` in `es`, `Revisão automática` in `pt-BR`, `Vérification auto` in `fr`, `Auto-Prüfung` in `de`, `自動レビュー` in `ja`, `自动审核` in `zh-CN`, `자동 검토` in `ko`). |
| **Side chat** | Quick parallel fork off a conversation. | Short & natural (`Chat aparte` in `es`, `Chat paralelo` in `pt-BR`, `Discussion annexe` in `fr`, `Nebenchat` in `de`, `サイドチャット` in `ja`, `旁聊` in `zh-CN`, `사이드 채팅` in `ko`). |
| **Start fresh** | Begin a new session while retaining Bot memory and files. | Warm & clear (`Empezar de cero` in `es`, `Começar do zero` in `pt-BR`, `Repartir à zéro` in `fr`, `Neu starten` in `de`, `新しく始める` in `ja`, `重新开始` in `zh-CN`, `새로 시작` in `ko`). |

### Recommended Product Term Consistency Table

| Term | `es` | `pt-BR` | `fr` | `de` | `ja` | `zh-CN` | `ko` |
|---|---|---|---|---|---|---|---|
| Bot | Bot | Bot | Bot | Bot | Bot | Bot | Bot |
| Room | Sala | Sala | Salon | Raum | ルーム | 房间 | 룸 |
| Routine | Rutina | Rotina | Routine | Routine | ルーティン | 例程 | 루틴 |
| Vault | Bóveda | Cofre | Coffre | Tresor | Vault | 保险库 | 보관함 |
| Needs you | Te necesita | Precisa de você | Vous attend | Braucht dich | 要対応 | 需要你处理 | 확인 필요 |
| Skills | Skills | Skills | Compétences | Skills | スキル | 技能 | 스킬 |
| Labs | Labs | Labs | Labs | Labs | Labs | 实验室 | 실험실 |

## 3. Tone & Voice

Threebot sounds **concise, warm, and technical-but-human**:
- Prefer plain everyday words over stiff corporate jargon ("Couldn't save settings", not "An error occurred while persisting configuration").
- Keep button labels, tabs, and menu items short so they fit mobile sheets, sidebar rows, and pill buttons without wrapping awkwardly.
- Preserve punctuation cues: keep `…` (ellipsis) on actions that open a dialog (`Export Bot…`, `Import Bot…`) or indicate in-progress states (`Loading…`, `Saving…`).
- Keep curly quotes or idiomatic locale quotes (`« … »` in `fr`, `„…“` in `de`, `「…」` in `ja`/`zh-CN`) where appropriate.

### Register per Locale
- **`es` (Español):** Neutral international Spanish, informal direct address (`tú`), natural imperative for buttons (`Guardar`, `Eliminar`).
- **`pt-BR` (Português (Brasil)):** Natural Brazilian Portuguese (`você`), infinitive for action buttons (`Salvar`, `Excluir`).
- **`fr` (Français):** Polite modern product French (`vous`), infinitive for buttons (`Enregistrer`, `Supprimer`), non-breaking spaces before `:`, `?`, `!` where natural.
- **`de` (Deutsch):** Friendly modern dev-tool German (`du` / `dein`), concise infinitive buttons (`Speichern`, `Löschen`).
- **`ja` (日本語):** Polite `です・ます` for descriptions/sentences, concise verb/noun labels for buttons (`保存`, `削除`).
- **`zh-CN` (简体中文):** Clean, natural Simplified Chinese (mainland software conventions), concise UI labels (`保存`, `删除`), standard spacing around Latin brand names/numbers if desired.
- **`ko` (한국어):** Polite `해요체` for messages/descriptions, concise noun/action labels for buttons (`저장`, `삭제`).

## 4. Placeholder & ICU Syntax Rules (Strict CI Enforced)

Every catalog is checked by `validateCatalog(locale, catalog)` in `shared/i18n/validate.mts`:

1. **100% Key Parity:** Every key from `shared/i18n/en.mts` must exist with a non-empty string, and no unknown keys may be added.
2. **Exact Variable Names:** Never translate, rename, add, or drop `{variable}` placeholders.
   - Good: `"Chat with {name}"` -> `"Chatear con {name}"`
   - Bad: `"Chatear con {nombre}"` (fails `missing-placeholder` + `extra-placeholder`)
3. **Valid ICU Plural Syntax:**
   - Every `{count, plural, ...}` block MUST include an `other { ... }` branch.
   - Valid plural selectors are `zero`, `one`, `two`, `few`, `many`, `other`, and exact matches `=0`, `=1`, `=2`, etc.
   - Use `#` inside plural branches to render the locale-formatted number (e.g. `one {# Bot} other {# Bots}`).
   - In languages with no singular/plural noun distinction (`ja`, `zh-CN`, `ko`), keep `{count, plural, ...}` with `other` (and `zero` when `en` has a special empty phrase), e.g.:
     - `en`: `"{count, plural, zero {Nothing open} one {# open to-do} other {# open to-dos}}"`
     - `ja`: `"{count, plural, zero {未完了なし} other {未完了 # 件}}"`
     - `zh-CN`: `"{count, plural, zero {暂无待办} other {# 项待办}}"`
     - `ko`: `"{count, plural, zero {열린 할 일 없음} other {열린 할 일 #개}}"`
4. **Braces & Apostrophes:**
   - Never leave unbalanced `{` or `}`.
   - Normal apostrophes before letters (`l'utilisateur`, `don't`) are treated literally — do **not** double them.
   - To include a literal `{`, `}`, or `#` inside a plural branch, wrap it in single quotes (`'{'`, `'}'`, `'#'`).
5. **Verification:**
   - Catalog files live at `shared/i18n/locales/<locale>.mts` and export `export const catalog: MessageCatalog = { ... }; export default catalog;`.
   - Run `npm run typecheck --prefix server`, `npm run build --prefix web`, `node --test server/i18n.test.mts`, and `node --test web/tests/i18n-engine.test.mts` to verify 100% parity.

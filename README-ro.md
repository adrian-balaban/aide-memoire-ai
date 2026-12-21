# 🧠 aide-memoire-ai

[![CI](https://github.com/adrian-balaban/aide-memoire-ai/actions/workflows/quality-gate.yml/badge.svg?branch=main)](https://github.com/adrian-balaban/aide-memoire-ai/actions/workflows/quality-gate.yml) [![Release](https://img.shields.io/github/v/release/adrian-balaban/aide-memoire-ai)](https://github.com/adrian-balaban/aide-memoire-ai/releases) [![License: AGPL-3.0-or-later](https://img.shields.io/github/license/adrian-balaban/aide-memoire-ai)](LICENSE)

**Asistentul tău AI uită totul la finalul fiecărei sesiuni. Acest plugin rezolvă problema.**

Memorie persistentă și căutabilă pentru asistenții AI de programare. **Compatibil și testat:** Claude Code și Google Antigravity & Gemini. **Implementat, dar încă netestat:** orice alt client compatibil cu Model Context Protocol (MCP), precum GitHub Copilot agent mode. Memoriile sunt fișiere Markdown simple pe discul tău, pe care le poți citi, edita, căuta cu grep și versiona cu git, sau le poți deschide ca vault [Obsidian](docs/HOW-IT-WORKS.md#-obsidian) (în engleză). Modificările făcute manual apar după o sesiune nouă în Claude Code, sau după o repornire ori `rebuild_index` la ceilalți asistenți.

[🇬🇧 English](README.md) · 🇷🇴 Română

- **Ce primești:** asistentul poate salva ce îi spui („ține minte că…”), regăsi informația în orice sesiune ulterioară și o poate actualiza sau șterge. În Claude Code vede în plus, la începutul fiecărei sesiuni, un index al memoriilor și salvează singur 0–3 lecții înainte de compactarea contextului și la încheierea sesiunii.
- **Unde se păstrează:** în `~/.aide-memoire-ai/`, câte un fișier `.md` pentru fiecare memorie, un singur vault pentru toate proiectele. Nu ai nevoie de un server separat sau de un cont. Memoriile etichetate `org` pot ajunge (opțional) într-un repo Git comun, după un filtru de confidențialitate care blochează secrete, numere de card și IBAN, numere de telefon formatate și adrese de email din afara domeniilor permise. Filtrul lucrează doar pe tipare: nume, adrese și numere de identificare naționale nu sunt prinse (vezi [Confidențialitate](#confidențialitate-ce-pleacă-de-pe-mașina-ta)).
- **Cost:** free și open source (AGPL-3.0-or-later din 2.0.0; versiunile anterioare sunt MIT). Pluginul are ~1–2 MB; profilul implicit descarcă la prima utilizare un model local multilingv (449 MB; 87 MB pentru cel doar în engleză; `--no-vector` îl omite).

![Bucla sesiunii](docs/diagrams/session-loop-ro.svg)

## Origine

aide-memoire-ai este un proiect scris de la zero, independent. Design-ul de bază — memoriile Markdown, un server MCP, hook-uri la pornirea sesiunii și înainte de compactare, memoriile personale și org într-un repo Git comun — și primul său nume, total-recall, au fost inspirați de un plugin intern al cărui autor a contribuit la un proiect pentru un client. Niciun cod, documentație, configurare sau date din acel proiect nu fac parte din aide-memoire-ai. Redenumit de la total-recall la aide-memoire-ai în versiunea 3.0.0.

## Dintr-o privire

- **Licență:** AGPL-3.0-or-later, free (versiunile până la 1.10.0 inclusiv sunt MIT). **Întreținător:** o singură persoană, [Adrian Balaban](https://github.com/adrian-balaban), după posibilități — issue-urile sunt binevenite; pull request-urile externe așteaptă CLA ([CONTRIBUTING](CONTRIBUTING.md)). Nu există SLA, nu se promite un calendar de release-uri, iar doar ultima versiune primește corecturi ([SECURITY](SECURITY.md)).
- **Maturitate:** release-uri cu tag din august 2026. Ultima bază de măsură (v2.0.0): 1.095 de teste unitare (plus 162 de verificări de arhitectură și 26 de teste de integrare), acoperire 97%, scor de mutație 86% pe 19 module. Release-urile se construiesc pe GitHub Actions din `main`, după verificările de calitate, și se publică în branch-ul `release`; pluginul **nu este semnat** (doar launcherul npx are provenance npm).
- **Fișierele rămân locale** implicit. Furnizorul modelului vede ce citește asistentul, iar Claude Code trimite ultimul 1 MiB din istoricul sesiunii (transcript) la `claude -p` pentru captura automată (partea de la încheierea sesiunii se oprește cu `TR_SESSION_END_EXTRACT=0`; cea dinainte de compactare deocamdată nu). Singurul alt trafic spre exterior sunt descărcările de pachete și de model la instalare (profilul Complete) și, dacă optezi pentru asta, repo-ul git al propriei echipe.
- **Riscul vault-ului de echipă:** oricine are drept de push pe repo-ul echipei poate edita orice memorie, iar nimic nu e revizuit înainte să devină activ pentru toată echipa ([detalii](#configurare-pentru-echipă-vault-org)). Sincronizarea echipei e automată în Claude Code și Gemini/Antigravity; la ceilalți asistenți setează `"orgSync": "server"` ca serverul să facă push, iar memoriile colegilor le aduci manual.
- **Indexul are plafon implicit:** `indexMaxEntries` are valoarea implicită 300 (circa 10k tokeni); `0` elimină plafonul. O memorie costă 30–40 de tokeni (exemple fără plafon: circa 4,3k la 114 memorii, 32–40k la 1.000 și 162–200k la 5.000), iar intrările dincolo de plafon rămân accesibile prin căutare.
- **Unelte spec-driven (active implicit; gândite pentru arhitecți și lideri de dezvoltare/testare):** leagă deciziile de ID-urile cerințelor și semnalează orice regulă etichetată din fișierele ADL (reguli de arhitectură în text simplu) al cărei `[ID]` nu apare în niciun fișier de test. Este o potrivire de text: testele nu sunt rulate, iar un test dezactivat tot contează. Cinci din cele 22 de unelte, circa 1.400–1.600 de tokeni de definiții pe sesiune. Nu folosești fișiere ADL? Ignoră-le sau setează `"specDriven": {"enabled": false}` în `~/.aide-memoire-ai/config.json`. [Lucru spec-driven și ADL](docs/SPEC-DRIVEN.md) (în engleză).

Cifre complete: [Metrici de calitate](docs/QUALITY.md) · [Limite](#limite) mai jos.

## Pornire rapidă

**Ai nevoie de:** Node.js 22+, git, clientul `claude` pentru Claude Code, pe Linux, macOS sau Windows cu Git Bash (plus un `node.exe` de Windows în PATH; Node instalat doar în WSL nu contează). Rulează `install.sh` în Git Bash, nu în PowerShell. Lansatorul npx caută singur Git Bash, dar pe o mașină cu WSL poate alege bash-ul din WSL. Autorul nu a testat pe Windows.

### Din sursă / fork

`git clone https://github.com/adrian-balaban/aide-memoire-ai.git && cd aide-memoire-ai && ./install.sh` construiește pluginul din clona ta și îl instalează, în loc să aducă build-ul `release` din marketplace. Pentru forkuri și cod de pe `main` nelansat încă: [INSTALL.md § Install from a local clone](plugins/aide-memoire-ai/INSTALL.md#-install-from-a-local-clone-build-it-yourself) (în engleză).

### Claude Code

**O singură comandă în loc de pașii 1 și 2:** `npx @adrian-balaban/aide-memoire-ai` adaugă marketplace-ul, instalează pluginul și rulează scriptul de instalare; acceptă aceleași opțiuni ca `install.sh` (`-y`, `--strict`, `--no-vector`, `--vscode`, `--org-repo …`). Folosește numele cu scope: `aide-memoire-ai` fără scope de pe npm este o unealtă fără legătură. Pachetul npm conține doar acest lansator; pluginul vine în continuare din branch-ul `release` al acestui repo. Apoi continuă cu pasul 3.

1. Scrie comenzile astea în chatul Claude Code (sau rulează `claude plugin …` într-un terminal). Folosește ID-ul complet, fiindcă alte pluginuri au același nume:

   ```text
   /plugin marketplace add adrian-balaban/aide-memoire-ai
   /plugin install aide-memoire-ai@my-claude-plugins
   ```

2. Într-un terminal (pe Windows: Git Bash), rulează o singură dată scriptul de instalare. Creează vault-urile, înregistrează serverul MCP și construiește indexul, și întreabă profilul (**Complete**, implicit, adaugă căutare semantică locală; **Minimal**, sau `--no-vector`, doar căutare de text) și dacă adaugi un vault de echipă (implicit nu). `-y` acceptă ambele valori implicite; pune-l după ghilimeaua de închidere. Pentru instalări nesupravegheate adaugă `--strict` (vezi [Flotă și instalări nesupravegheate](plugins/aide-memoire-ai/INSTALL.md#-fleet-and-unattended-installs), în engleză). Comanda găsește cea mai recentă versiune din cache:

   ```bash
   bash "$(ls -d ~/.claude/plugins/cache/my-claude-plugins/aide-memoire-ai/*/ | sort -V | tail -1)install.sh"
   ```

3. Spune-i lui Claude să folosească aide-memoire-ai în locul fișierelor `MEMORY.md` integrate. Adaugă asta în `~/.claude/CLAUDE.md` (creează fișierul dacă nu există; pe Linux și macOS `~` este folderul tău home, deci `mkdir -p ~/.claude && nano ~/.claude/CLAUDE.md` îl creează și îl deschide, cu orice editor; pe Windows `~` este `C:\Users\<tu>`):

   ```markdown
   ## Memory

   Use aide-memoire-ai exclusively for all memories, in every project.

   - Store via `store_memory` / `update_memory`; recall via `search_index` / `recall_memory` / `get_memories_by_keys`. Tools are namespaced `mcp__plugin_aide-memoire-ai_aide-memoire-ai__*` — use that prefix in CLAUDE.md permission allowlists.
   - NEVER use the harness file-based memory (`memory/`, `MEMORY.md`) or `.remember/`.
   - If aide-memoire-ai is unavailable, tell me and skip persisting — do not silently fall back.
   ```

   Acest pas e necesar: fără el, Claude Code continuă să-și folosească propria memorie bazată pe fișiere alături de aide-memoire-ai; ca să anulezi, șterge blocul. Dacă folosești și pluginul oficial `remember`, dezactivează-l: amândouă fac același lucru.

4. Repornește Claude Code (`/exit`, apoi `claude`; aprobă uneltele aide-memoire-ai când ți se cere) și verifică: spune _„ține minte că proiectul ăsta folosește Gradle 8 și JUnit 5”_. Apare un fișier nou într-un subfolder din `~/.aide-memoire-ai/personal-vault/`. Într-o sesiune nouă, întreabă _„ce build tool folosește proiectul?”_. Apoi cere asistentului să apeleze `get_stats`: îți arată totalurile, erorile recente și dacă căutarea semantică e pornită. Dacă lipsesc uneltele, rulează `/mcp` și caută `aide-memoire-ai`.

### Alți asistenți

Gemini/Antigravity, VS Code, Codex, Cursor, Windsurf, Claude Desktop. INSTALL.md are pași pentru Gemini/Antigravity, VS Code și Codex, plus notele pentru Windows și toate opțiunile: [INSTALL.md](plugins/aide-memoire-ai/INSTALL.md) (în engleză). Pentru ceilalți clienți, folosește blocul de mai jos.

<details>
<summary>Orice client MCP: varianta scurtă</summary>

```bash
git clone --depth 1 -b release https://github.com/adrian-balaban/aide-memoire-ai.git ~/aide-memoire-ai-plugin
cd ~/aide-memoire-ai-plugin/plugins/aide-memoire-ai && ./install.sh -y
```

Fără CLI-ul `claude`, scriptul avertizează că a sărit peste înregistrarea MCP: e normal (pentru VS Code, adaugă `--vscode`). Apoi înregistrează serverul în configurarea MCP a clientului (comanda `bash`, cu argumentul: calea absolută către `scripts/start-server.sh`), de exemplu în formatul `mcpServers`:

```json
{
  "mcpServers": {
    "aide-memoire-ai": {
      "command": "bash",
      "args": [
        "/home/you/aide-memoire-ai-plugin/plugins/aide-memoire-ai/scripts/start-server.sh"
      ]
    }
  }
}
```

Pentru Codex, aceeași comandă și același argument merg în `~/.codex/config.toml`. Adaugă blocul `## Memory` de la pasul 3 în fișierul de instrucțiuni al asistentului. Fără hook-uri, asistentul citește resursa `aide-memoire-ai://index` și promptul `memory-workflow` în loc de un index injectat. Ca să verifici că merge, cere asistentului să apeleze `get_stats`.

</details>

## Utilizare zilnică

| Spui                                                         | Ce se întâmplă                                                                                                   | Unealtă                                |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| _„ține minte că am ales PostgreSQL pentru JSONB”_            | Se scrie o memorie în `~/.aide-memoire-ai/personal-vault/`                                                          | `store_memory`                         |
| _„ține minte pentru echipă că facem deploy în eu-central-1”_ | Etichetată `org`, filtrată și trimisă în repo-ul echipei                                                         | `store_memory`                         |
| _„ce am decis despre baza de date?”_                         | Asistentul caută și citește memoriile potrivite                                                                  | `search_index`, `recall_memory`        |
| _„memoria asta e depășită, actualizeaz-o”_ / _„șterge-o”_    | Fișierul e editat sau șters                                                                                      | `update_memory`, `delete_memory`       |
| nimic (Claude Code)                                          | Înainte de compactare și la închiderea sesiunii se salvează 0–3 lecții (dezactivare: `TR_SESSION_END_EXTRACT=0`) | hook-urile `PreCompact` / `SessionEnd` |

Toate proiectele folosesc același vault. Numește proiectul în memorie („în serviciul de billing, …”) ca să le ții separate în rezultatele căutării.

## Datele tale

Fiecare memorie e un fișier Markdown cu un mic antet YAML:

```markdown
---
title: "Prefer PostgreSQL for relational data"
tags: [architecture, database]
importanceScore: 0.8
updated: 2026-06-15T14:30:00Z
---

## Executive Summary

Prefer PostgreSQL over MySQL for new projects because of JSONB support…
```

`## Executive Summary` este partea pe care asistentul o citește prima; spune de ce contează memoria.

| Tip          | Fișiere                                                              | Dacă se pierd                                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Sursă**    | fișierele `.md` din `~/.aide-memoire-ai/personal-vault/`                | pierdute definitiv, dacă nu le restaurezi din repo-ul git local al vault-ului                                                                                                                                           |
| **Derivate** | `index.json`, `invertedIndex.json`, `.index-cache.txt`, `vectors.db` | se reconstruiesc din fișierele `.md` (contoarele de accesare se resetează; `.index-cache.txt` doar la pornirea sesiunii, în Claude Code și Gemini). `index.json`-ul org din repo-ul echipei nu se reface: nu-l modifica |

Exportul e JSON simplu (`export_memories`). Vine în răspunsul asistentului, deci trece prin contextul modelului, și lasă deoparte contoarele de accesare, confirmările, marcajele și versiunile arhivate ([Formatul exportului](docs/TOOLS.md#export-format), în engleză). Pentru backup, copiază `personal-vault/` și `config.json` din `~/.aide-memoire-ai/`; repo-ul git local al vault-ului e pe același disc, deci nu e un backup în sine. Pentru mutare pe altă mașină: instalează, copiază cele două în `~/.aide-memoire-ai/`, rulează din nou scriptul de instalare, apoi cere _„reconstruiește indexul”_. Memoriile org revin din repo-ul echipei.

## Limbi

Căutarea de text merge în orice limbă scrisă cu alfabet latin, ignorând majoritatea diacriticelor, atâta timp cât întrebarea și memoria folosesc aceleași cuvinte; nu vede alte alfabete. Căutarea semantică opțională (activă implicit în profilul „Complete”) suportă potrivire între limbile acoperite de modelul implicit (50+ limbi), inclusiv chirilică, greacă, arabă, chineză și japoneză: din 1.6.8 e multilingv.

Lucrezi doar în engleză? Un model mai mic (87 MB față de 449 MB) se setează dintr-o linie de configurare: [Cum funcționează → Limbi](docs/HOW-IT-WORKS.md#languages) (în engleză).

## Asistenți suportați

| Asistent                                                      | Unelte | Index la pornirea sesiunii                                           | Captură automată                                                           | Sincronizare echipă                         | Testat |
| ------------------------------------------------------------- | ------ | -------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------- | ------ |
| **Claude Code**                                               | ✅     | ✅                                                                   | ✅                                                                         | ✅ automată                                 | ✅     |
| **Gemini/Antigravity** (`--gemini`, necesită CLI-ul `agy`; căutarea semantică poate lipsi, vezi [INSTALL.md](plugins/aide-memoire-ai/INSTALL.md#geminiantigravity), în engleză)    | ✅     | ⚠️ prin fișierul de instrucțiuni (Gemini ignoră ieșirea hook-urilor) | ⚠️ doar dacă e instalat CLI-ul `claude` (captura rulează atunci pe Claude) | ✅ automată                                 | ✅     |
| **VS Code, Copilot** (`--vscode`)                             | ✅     | ⚠️ prin fișierul de instrucțiuni                                     | ❌ folosește promptul `extract-session-learnings`                          | ⚠️ push cu `orgSync: "server"`, pull manual | ❌     |
| **Codex, Cursor, Windsurf, Claude Desktop, alți clienți MCP** | ✅     | ⚠️ prin fișierul de instrucțiuni                                     | ❌ folosește promptul `extract-session-learnings`                          | ⚠️ push cu `orgSync: "server"`, pull manual | ❌     |

Toate cele 22 de unelte funcționează în toți clienții. „Prin fișierul de instrucțiuni” înseamnă că adaugi blocul `## Memory` de la pasul 3 în fișierul de instrucțiuni al asistentului tău, iar asistentul citește `aide-memoire-ai://index` sau apelează `search_index`, așa cum îi spune blocul. **Testat** înseamnă că instalarea a fost rulată de la cap la coadă. Autorul nu a avut la dispoziție Cursor, Windsurf, Claude Desktop, VS Code/Copilot sau o mașină Windows, deci aceste rânduri sunt netestate: serverul a fost verificat prin stdio (`initialize`, `tools/list`, `get_stats`), iar configurația clientului este forma standard `mcpServers`. Rapoartele sunt binevenite.

## Cum e construit

- Fișierele Markdown simple sunt sursa de adevăr; toate indexurile sunt derivate din ele și se reconstruiesc.
- Un server MCP stdio (TypeScript) plus hook-uri de ciclu de viață; pornește în aproximativ 0,15 s (mediană 140 ms pe un runner GitHub, [Calitate](docs/QUALITY.md), în engleză).
- Căutarea e TF-IDF cu o curbă a uitării, opțional combinată cu vectori locali. Căutarea nu face niciun apel la un LLM.
- Filtrul de confidențialitate blochează în caz de dubiu, înainte de orice push.
- Diagrame C4 și invarianți: [Arhitectura](plugins/aide-memoire-ai/ARCHITECTURE.md).

## Confidențialitate: ce pleacă de pe mașina ta

- **Fișierele rămân locale.** Vault-ul personal nu e trimis nicăieri; repo-ul git local blochează orice push. Fișierele nu sunt criptate: folosește criptarea discului și restricționează permisiunile fișierelor de pe mașină.
- **Captura automată citește ce a citit sesiunea** (pagini web, rezultatele uneltelor) și salvează lecțiile fără revizuire. Ele apar în sesiunile următoare, în toate proiectele, așa că verifică-le din când în când cu _„listează memoriile recente”_.
- **Modelul vede ce citește:** indexul, memoriile regăsite și, în Claude Code, ultimul 1 MiB din istoricul sesiunii (transcript, trimis la `claude -p` pentru captura automată; vezi [Dintr-o privire](#dintr-o-privire) ce se poate opri).
- **Alte conexiuni la rețea:** modelul semantic se descarcă o dată de pe Hugging Face (păstrat în `~/.aide-memoire-ai/models/`); vault-ul de echipă folosește git. Fără telemetrie.
- **Se partajează doar memoriile etichetate `org`**, și doar după ce trec filtrul. Asistentul alege eticheta, iar o memorie etichetată e trimisă fără să te întrebe. Filtrul blochează în caz de dubiu: dacă nu poate verifica o memorie, nu trimite nimic. Filtrul recunoaște tipare, nu sens: nume de servere interne, nume de clienți, informații de business, nume de persoane, adrese și numere de identificare naționale trec de el, deci nu le eticheta `org`.
- **Memoriile colegilor ajung la modelul tău.** Intrările lor din index sunt marcate ca date de referință, nu ca instrucțiuni; memoriile complete pe care le regăsești nu sunt, iar `orgInjection` nu le acoperă. Asta reduce riscul de prompt injection, dar nu îl elimină: dă drept de push doar oamenilor în care ai încredere sau setează `orgInjection` la `titles` ori `off`. Vezi [SECURITY.md](SECURITY.md) și [vulnerabilitățile cunoscute](VULNERABILITIES.md) (în engleză).
- **Poți renunța fără pierderi.** Memoriile rămân ca fișiere `.md` pe care le păstrezi, iar `export_memories` îți dă și JSON, cu mai puține câmpuri. Dezinstalare în Claude Code: `claude plugin uninstall aide-memoire-ai@my-claude-plugins` (memoriile rămân în `~/.aide-memoire-ai/`). Șterge și blocul `## Memory` din `~/.claude/CLAUDE.md`; șterge `~/.aide-memoire-ai/` ca să elimini toate datele. Pentru a șterge complet o memorie, urmează [Ștergerea unei memorii](SECURITY.md#erasing-a-memory) (în engleză).

### Facte despre protecția datelor

| Întrebare | Răspuns |
|---|---|
| Sunt în cauză date personale? | Da. O memorie poate conține nume și detalii despre clienți, deci tu decizi ce salvezi. |
| Unde se află | Pe discul tău, în `~/.aide-memoire-ai/`. Repo-ul git al echipei conține doar memoriile `org`. |
| Cine primește date | Furnizorul modelului: ce citește asistentul și, în Claude Code, ultimul 1 MiB din transcript pentru captura automată. Pe Gemini/Antigravity, captura automată trimite transcriptul și la Claude prin `claude -p`, când CLI-ul `claude` e instalat. Gazda git a echipei pentru memoriile `org`. Hugging Face și gazdele de pachete primesc cererile de descărcare (adresa IP și user agent-ul), nu conținutul memoriilor. Autorul nu primește nimic: nu există telemetrie și nici server. |
| Retenție | Nimic nu expiră automat. O memorie ștearsă rămâne în istoricul git și în `.superseded/` până e ștearsă complet ([procedura](SECURITY.md#erasing-a-memory), în engleză). Retenția jurnalelor locale nu e documentată. |
| Criptare | Nu o asigură pluginul. Folosește criptarea discului. |
| Transferuri | Stabilite de furnizorul modelului, de gazda git și de Hugging Face. Pluginul nu trimite nimic în plus. Verifică termenii lor. |

## Configurare pentru echipă (vault org)

**Controlul accesului e slab: oricine are drept de push pe repo-ul echipei poate edita orice memorie sau o poate publica în numele altcuiva, și nimic nu e revizuit înainte să devină activ pentru toată echipa.** Tratează-l ca pe un wiki comun.

Pe scurt: creează un repo Git privat cu un branch `knowledge` (fără pull request-uri obligatorii), apoi fiecare coleg rulează din nou scriptul de instalare cu `--org-repo <url> --allowed-email-domain <domeniu>`. De aici înainte, memoriile etichetate `org` se sincronizează automat în Claude Code și Gemini/Antigravity; la ceilalți asistenți setează `"orgSync": "server"` ca serverul să le trimită, iar pull-ul îl faci manual. Pașii, verificarea și lista de verificare pentru introducerea în echipă: [INSTALL.md → Vault org](plugins/aide-memoire-ai/INSTALL.md#-org-vault-team-memory) (în engleză).

Începe singur și adaugă echipa mai târziu: `install.sh` poate fi rulat din nou fără probleme. Setările (`orgBranch`, `orgSync`, `allowedEmailDomains`, `orgInjection`, căile vault-urilor): [Cum funcționează → Configurare](docs/HOW-IT-WORKS.md#configuration) (în engleză).

## Actualizare, backup și depanare

- **Actualizare (Claude Code):** `claude plugin update aide-memoire-ai@my-claude-plugins`, repornește, apoi rulează din nou scriptul de instalare (actualizarea nu îl rulează).
- **Alți asistenți:** pașii de actualizare și dezinstalare sunt în [INSTALL.md → Install without Claude Code](plugins/aide-memoire-ai/INSTALL.md#-install-without-claude-code) (în engleză).
- **Recuperezi o memorie:** în Claude Code și Gemini, vault-ul personal primește un commit în repo-ul git local la finalul fiecărei sesiuni: `git -C ~/.aide-memoire-ai/personal-vault log`, `git restore` pe ce îți trebuie, apoi ceri _„reconstruiește indexul”_ (`rebuild_index`). Cu alți asistenți, fă tu commit-ul. Versiunile arhivate (`.superseded/`) și `vectors.db` nu sunt în acel repo.
- **Ceva pare în neregulă:** `get_stats` arată erorile recente și dacă e pornită căutarea semantică. În Claude Code, pornirea sesiunii te avertizează când push-urile de echipă sau captura automată eșuează repetat. Dacă după o actualizare căutarea semantică e oprită, rulează `npm rebuild better-sqlite3` în folderul pluginului.

## Limite

- **Indexul injectat are plafonul `indexMaxEntries`** (implicit 300; `0` = fără plafon; costul e în [Dintr-o privire](#dintr-o-privire)). Curăță cu `prune_memories`: îți arată candidații și nu șterge nimic.
- **Căutarea de text citește titlul, etichetele și primele 500 de caractere** ale fiecărei memorii, nu tot textul. Pune informația-cheie la început.
- **Mai multe sesiuni în paralel** scriu fișiere separate (câte unul pe memorie), dar o memorie salvată într-una poate lipsi din căutările alteia până când aceasta repornește ([detalii](docs/HOW-IT-WORKS.md), în engleză).
- **Nimic nu se șterge automat.** Curba uitării doar ordonează rezultatele. O memorie ștearsă rămâne în istoricul git local al vault-ului și în `.superseded/`.
- **Captura automată** rulează doar unde e instalat CLI-ul `claude` și doar partea de la încheierea sesiunii poate fi oprită (`TR_SESSION_END_EXTRACT=0`).
- **Calitatea căutării nu e încă măsurată** pe un set de evaluare; e în [backlog](backlog-and-plans/BACKLOG.md) (în engleză).

## Licență

Din versiunea 2.0.0, aide-memoire-ai este distribuit sub [GNU Affero General Public License v3.0 sau o versiune ulterioară](LICENSE) (AGPL-3.0-or-later). Versiunile până la 1.10.0 inclusiv, precum și fiecare commit făcut înainte de relicențiere, rămân sub [licența MIT (Expat)](https://directory.fsf.org/wiki/License:Expat). Serverul MCP rulează local, prin stdio. Clauza de rețea din AGPL se aplică dacă rulezi o versiune modificată ca serviciu accesibil prin rețea.

Componente terțe:

- **Dependențele npm** sunt sub licențe MIT, ISC, BSD-2/3-Clause, Apache-2.0, 0BSD sau duale (MIT/Apache, MIT/WTFPL, CC0), cu o excepție: `@img/sharp-libvips-*` (LGPL-3.0-or-later), o bibliotecă nativă adusă de `@huggingface/transformers` → `sharp`. Este folosită nemodificată, iar pentru ea se aplică termenii LGPL.
- **Modelele Hugging Face** sunt descărcate de tine la prima utilizare. Nu fac parte din acest repo și nu sunt acoperite de AGPL:
  - `Xenova/paraphrase-multilingual-MiniLM-L12-v2` (implicit): conversia Xenova nu declară o licență proprie; modelul original `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` este Apache-2.0.
  - `Xenova/all-MiniLM-L6-v2` (varianta doar în engleză): Apache-2.0.

Contribuțiile vor necesita un Contributor License Agreement semnat, pus în funcțiune înainte de acceptarea primului pull request extern; vezi [CONTRIBUTING.md](CONTRIBUTING.md).

## Mai mult (în engleză)

- [Cum funcționează](docs/HOW-IT-WORKS.md): stocarea, câmpurile din frontmatter, configurarea, căutarea și curba uitării, hook-urile, Obsidian
- [Cele 22 de unelte](docs/TOOLS.md) și formatul exportului
- [Lucru spec-driven și ADL](docs/SPEC-DRIVEN.md): leagă deciziile de cerințe și regulile de arhitectură de teste, cu un exemplu de cinci minute
- [Arhitectura](plugins/aide-memoire-ai/ARCHITECTURE.md): diagrame C4, model de date, fluxul de scriere
- [Metrici de calitate](docs/QUALITY.md): teste, scor de mutație, complexitate, cuplare, livrare, scalare
- [Proiecte similare](docs/COMPARISON.md) · [Securitate](SECURITY.md) · [Vulnerabilități cunoscute](VULNERABILITIES.md) · [Model de amenințări](docs/THREAT-MODEL.md) · [Ghid de instalare](plugins/aide-memoire-ai/INSTALL.md)

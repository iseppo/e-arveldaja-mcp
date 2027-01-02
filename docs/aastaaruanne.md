# Aastaaruande ettevalmistamine e-arveldaja MCP-ga

Versioon 0.79.0. Esimene küsimus on, kas e-arveldaja on andmed juba edastanud. Ava **Aruandlus → Majandusaasta aruannete esitamine**. Kontrolli ettevõtet, perioodi, aruande tüüpi ja edastamise aega.

- Kui olemasoleva perioodi real on **OK**, jätka olemasoleva aruandega aruandluskeskkonnas. Enne uut edastust selgita, mis eelmisega juhtus. Andmete ülekandmine ei kinnita registrile esitamist.
- Kui rida puudub, kontrolli ka aruandluskeskkonnas pooleli või juba esitatud aruandeid. Mõni aruanne võib olla alustatud väljaspool e-arveldajat.
- E-arveldaja enda aastaaruanne teeb lõpetamiskanded. Ära tee samu kandeid MCP-ga juurde.

Vaata [RIKi Andmesilla juhendit](https://abiinfo.rik.ee/e-arveldaja/aruandlus/majandusaasta-aruannete-esitamine) ja [registrile esitamise samme](https://abiinfo.rik.ee/majandusaasta-aruannete-esitamine/10-aruande-esitamine-registrile).

## 1. Alusta kogu aasta kontrollist

Kopeeri vestlusse ja asenda kuupäevad oma ettevõtte omadega.

> Aita valmistada ette majandusaasta aruanne perioodi 01.07.2025–30.06.2026 kohta. Kontrolli enne ettevõtte nime. Tee jätkatav täielik aastakontroll. Too esmalt välja tõendatud vead ja summad, siis otsust vajavad küsimused ning lõpuks asjad, mille kohta andmeid ei jätkunud. Ära tee kandeid ega saada midagi.

Selleks sobib `run_accounting_report` kõigis tavaprofiilides.

```json
{"report":"year_check","year":2026,"date_from":"2025-07-01","date_to":"2026-06-30","coverage":"complete","annual_review":{},"fresh":true}
```

Aasta on perioodi lõppemise aasta. Lühikese esimese perioodi korral anna mõlemad kinnitatud kuupäevad. Avatud aasta tulemus on esialgne.

**Suurema makseajalooga ettevõte.** Kui ühe päringuga ei saa saldosid kontrollida, kasuta `run_accounting_report` aruannet `month_end` või `aging`. See loeb korraga kuni 100 makse või tasaarvelduse üksikasjad. Kui `balance_progress.status` on `pending`, korda sama päringut ja anna `balance_handle` väärtuseks viimase vastuse `balance_progress.balance_handle`. Piirangu korral oota enne jätkamist. `restart_required` või andmete muutumise korral alusta uuesti ilma tunnuseta. `incomplete` tähendab, et tõendeid jäi puudu. Pooleliolev kontroll ei kinnita saldo õigsust.

| Vastuse väli | Mida teha |
|---|---|
| `coverage.status = pending` | Korda sama päringut, lisa `coverage.coverage_handle` väärtus sisendisse `coverage_handle`. Jätkamiseks jäta `offset` ära. |
| `incomplete` | Vaata, millise allika andmed puuduvad. Kontrolli põhjuseid enne uuesti proovimist. |
| `restart_required` | Alusta uue päringuga ilma jätkamistunnuseta. Nii tee ka iga paranduse järel. |
| `complete` | Päringud on lõpetatud. Kontrolli endiselt leide, mustandeid, puudusi ja järelkontrolli ajavahemikku. |
| `next_offset` | Järgmised leiud saad sama tunnusega, andes selle väärtuse väljale `offset`. |
| `annual_review.checkpoint` | Anna see pärast uut täiskontrolli väljale `annual_review.previous`. `changed_checks` näitab muutunud kontrollide numbreid. Vaata ka kõiki endiselt avatud küsimusi. |

Kopeeri kogu kontrollpunkt. Väljal `finding_changes` näed uusi, muutunud, kadunud, muutumatuid ja ebakindlaid leide. Kasuta järgmise lehe saamiseks `annual_review.finding_offset` väärtusena välja `next_offset`. Vaata eraldi `unresolved_checks`. Kadunud leid ei tõenda parandust. Kui `finding_checkpoint_omitted` on `retry_full`, küsi enne kontrollpunkti säilitamist täisvaadet. Üle 64 leiu või vanema kontrollpunkti puhul jääb alles kontrollide võrdlus.

Server hoiab ühes protsessis kuni nelja jätkatavat lugemist. Tunnus kehtib kuni 30 minutit. Kui muutusid ainult arveread, võib loendi päis jääda samaks. Alusta pärast muudatusi alati uut kontrolli. Väliste tõendite võrdlemiseks anna andmed uuesti kaasa. Vastuseid ei salvestata raamatupidamise reegliteks.

## 2. Kontrolli bilansipäeva jääke

Loe `coverage_summary` alt eraldi andmete lugemise seisu ja kontrollide tulemusi. Ka täieliku lugemise järel võivad osa dokumente puududa. Küsi iga lahtise kontrolli juures `next_evidence` ning vaata, millal lõpeb järelkontroll. Suure andmemahu korral võid kasutada täielikul lugemisel `coverage_batch_size: 200`. Ühes voorus loetakse siis allika kohta kuni 200 detaili, kõigi allikate peale kuni 400. Pärast andmete muutmist alusta otsast.

> Näita 30.06.2026 seisuga lahtisi ostu- ja müügiarveid partnerite kaupa. Erista hiljem tasutud summad, ettemaksed, tasaarvestused ja sidumata maksed. Võrdle pearaamatuga. Koosta kontrollitud partnerite saldokinnituste kavandid, aga ära saada neid.

```json
{"report":"aging","as_of_date":"2026-06-30","detail":"full","fresh":true}
```

Kui 1000-eurosest arvest maksti juunis 300 ja juulis 700 eurot, on juuni lõpu jääk 700 eurot. Juulikuise tähtaja korral pole see juuni lõpus veel üle tähtaja. `total_open: null` tähendab teadmata summat. Vaata välju `gaps`, `unlinked`, `subsequent` ja `prepayments`. Välisvaluutas ja tõendamata seostega arved võivad vajada käsitsi kontrolli.

## 3. Lisa välised tõendid

> Võrdle pearaamatuga väljavõtteid ning inventuuri- ja maksuarvestuse tabeleid, mille annan. Näita iga erinevuse juures tõendi rea numbrit, mõjutatud kontot ja kandeid. Küsi puuduvat infot. Ära asenda teadmata summat nulliga.

Allpool on näitlik `annual_review` väärtus. Asenda `scope` esimese vastuse tunnusega ja kontod tegelike kontodega. Üks tõendirida peab hõlmama kogu valitud kontode jääki või käivet. Ära võrdle üht vara kogu ettevõtte põhivaraga.

```json
{
  "scope":"0123456789abcdef01234567",
  "evidence":[
    {"reference":1,"as_of":"2026-06-30","accounts":[1020],"positive_side":"D","source":{"kind":"bank","amount":3150.40}},
    {"reference":2,"as_of":"2026-06-30","accounts":[1700,1701],"positive_side":"D","source":{"kind":"fixed_assets","cards":[{"card_id":1,"opening":900,"additions":0,"disposals_net":0,"depreciation":300,"expected_depreciation":300,"impairment":0,"closing":600}]}},
    {"reference":3,"as_of":"2026-06-30","accounts":[2300,2800],"positive_side":"C","source":{"kind":"loan_schedule","opening":5000,"advances":0,"repayments":1000,"other_changes":0,"closing":4000,"interest_due":20,"current_accounts":[2300],"principal":[{"due":"2027-06-30","amount":1000},{"due":"2028-06-30","amount":3000}]}}
  ]
}
```

- Kasuta KMD, TSD ja palgalehe puhul õiget perioodi ning deebet-, kreedit- või netokäivet. Eralda palga tekkimine, väljamakse ja maksu tasumine.
- Võrdle MTA ettemaksukonto, puhkusekohustise ja laenu jääki eraldi. Laenugraafiku põhiosa jaotatakse 12 kuu piiril. Anna väljale `current_accounts` lühiajalise põhiosa kontod, mis sisalduvad ka väljal `accounts`. Kui kogu laen on pikaajaline, anna tühi loend. Puuduva jaotuse või erinevuse korral vajab tulemus ülevaatust. Intressi kontrollimiseks lisa eraldi saldovõrdlus.
- Põhivarale lisa ka akumuleeritud kulumi kontod. Varudel kontrolli loetud ja arvestuslikku kogust, ühikuhinda ja allahindlust.
- Investeeringutel kinnita ISIN, kogus, maakleri kogus ja arvestusmeetod. Soetusmaksumuse korral anna allahindluse hinnang, õiglase väärtuse korral turuväärtus eurodes. Maakleri raha kontrolli väärtpaberitest eraldi.
- Väliste andmete päritolu ja täielikkuse kinnitab kasutaja. Tööriist võrdleb sisestatud arve pearaamatuga. See ei laadi deklaratsioone MTA-st ega saada neid.

## 4. Võrdle aruandevorme

Standard- ja täisprofiilis, kui aastaaruande tööriistad on lubatud, kasuta `generate_annual_report_data`.

> Koosta 01.07.2025–30.06.2026 aruande tööleht. Võrdle eelmise kinnitatud aruande ja RIKis koostatud aruande arvudega. Näita eraldi ümardust, algsaldo erinevusi, puuduvaid võrdlusarve, EMTAK-i jaotamata tulu ja juhatuse hinnangut vajavaid lisasid.

```json
{"year":2026,"period_start":"2025-07-01","period_end":"2026-06-30","fresh":true,"worksheet":{"emtak":{"coverage":"complete"}}}
```

Esimese vastuse `worksheet.rows` annab kasutatavad rea tunnused. Lisa kinnitatud arvud järgmisse päringusse. Näide ühe rea võrdluseks, ülejäänud read jäävad kontrollimata.

```json
{
  "previous":{"company":"Näidis OÜ","from":"2024-07-01","to":"2025-06-30","source":"Kinnitatud aruanne, lk 3","unit":"EUR","confirmed":true,"approved":true,"rows":[{"id":"revenue","amount":49000}]},
  "rik":{"company":"Näidis OÜ","from":"2025-07-01","to":"2026-06-30","source":"RIKi kasumiaruanne","unit":"EUR","confirmed":true,"taxonomy":"worksheet-v1","rows":[{"id":"revenue","amount":52000,"comparative":49000}]}
}
```

Kasuta ettevõtte täpset nime. Töölehel on kulu negatiivne. Eelmise aasta korrigeerimisel lisa põhjus ja tõend. Vormide andmed tuleb anda tabeliridadena. PDF-ist või XBRL-ist automaatset importi pole. Toote praegune EMTAK-kood on vihje, mitte tõend ajaloolise arverea koodi kohta.

### Eelmise aruande eelvaade

Kui tabelis on eestikeelsed reanimed, alusta eraldi päringust. Näiteks lõpeb uus aruandeaasta 30.06.2026 ja eelmise aasta aruanne 30.06.2025.

```json
{"year":2026,"period_start":"2025-07-01","period_end":"2026-06-30","worksheet":{"preview_previous":{"company":"Näidis OÜ","from":"2024-07-01","to":"2025-06-30","source":"Kinnitatud aruanne lk 4","unit":"EUR","rows":"rida\tsumma\nMüügitulu\t49 000\nTööjõukulud\t-12 000"}}}
```

Üksnes päisega `rida\tsumma` saad väljale `template` kõik 21 põhirea nimetused ja tunnused. Väljal `optional` on vajaduse korral ka kaardistamata tulude ja kulude rida `unmapped`. Kasuta täpset nime või tunnust. Koonda finantstulud ja -kulud ise ning kontrolli, et muu omakapital ei sisaldaks varasemate perioodide jaotamata kasumit ega aruandeaasta tulemit. Siin võib tuhandete vahel olla tühik. Eelvaade toetab ainult eurodes töölehe vormi `worksheet-v1`.

Vigane või korduv rida peatab kogu impordi. Vaata väljalt `issues` reanumbrit koos päisereaga. Kontrolli väljalt `missing` puuduvaid ridu ja ära asenda neid oletatud nullidega. Võrdle väljundi `rows` summasid ja märke algdokumendiga. Alles pärast ettevõtte, perioodi ja aruande kinnitamise kontrolli asenda `preview_previous` objektiga `previous`. Säilita allika andmed, anna `rows` väärtuseks kontrollitud ridade loend ning lisa `confirmed=true` ja `approved=true`. Eelvaade ei säilita ridu ega kinnita aruannet.

### Tabelist kleepimine ja erinevuste selgitamine

Tabeli võib kleepida tekstina. Kopeeri päis ja kuni 400 andmerida. Veerge eraldab tabeldusmärk. Ära kasuta tuhandete eraldajat ega valemeid. Sendid võib eraldada koma või punktiga. RIKi arvud anna täiseurodes. Kui võrdlusarv puudub, jäta viimane lahter tühjaks ja säilita seda eraldav tabeldusmärk.

| Töölehe väli | Veerud järjekorras |
|---|---|
| `previous.rows` | `id`, `amount` |
| `rik.rows` | `id`, `amount`, `comparative` |
| `rik.emtak` | `code`, `amount` |
| `preparation.balances` | `account_id`, `closing_eur`, `evidence` |

Näiteks asenda ülal `rik.rows` väärtus tekstiga `"id\tamount\tcomparative\nrevenue\t52000\t49000"`. Säilita allikas, ettevõte, periood ja kinnitus. Korrigeerimised sisesta struktureeritud ridadena. Kui annad nii kinnitatud tootejaotuse kui ka vormi EMTAK-i read, võrdle iga koodi eraldi väljal `emtak.comparison`.

Valik `worksheet.differences_only=true` jätab välja täielikud põhiaruanded. Vaata üle `review_queue` ja tõendilüngad. Täisvaates asub järjekord väljal `worksheet.comparison.review_queue`. Iga omaniku selgituse jaoks lisa `worksheet.rik.reviews` loendisse vastava rea `review_id`, liik `category` (rounding, reclassification, correction, missing_data või other), põhjus `reason` ja tõend `evidence`. Selgitused tuleb järgmisel korral uuesti kaasa anda. Muutunud võrdluse korral näitab `stale_reviews` aegunud tunnuseid. Selgitus ei kaota erinevust ega kinnita kannet.

Kui omanik on tõendanud ühe euro ümardusvahe ühel lähtereal ja selgitus ei sõltu ühestki teisest reast, võib ta valida `review_id` väärtuseks selle rea `row_review_id`. Liik peab olema `rounding`. Reapõhist tunnust pakutakse ainult siis, kui täiseurodes vormisumma jääb täpsest summast vähem kui euro kaugusele, kõik jooksva aasta read on kaardistatud ja sisestatud, eraldi detailkaardistusi pole ning sama koondrea sees pole vastassuunalisi erinevusi. Nii saab selgitus sõltumatu rea muutumisel kehtima jääda. Sama rea kannete või lähteandmete muutus ja hiljem ilmnev vastassuunaline erinevus nõuavad uut kontrolli. Kasuta koondridade, ümberliigituste ja kahtluste korral alati tavalist `review_id`. Ühe euro vahe üksi ei tõenda ümardust.

Algkannete vaatamiseks küsi eraldi `worksheet.postings={"row":"revenue"}`. Otsi sama rea alt `movements.page`. Järgmised kuni 50 rida saad, kui annad koos rea tunnusega kaasa `fingerprint` ja väljale `offset` väärtuse `next_offset`. Muutuse korral alusta uuesti. Koondrea allikad leiad väljal `sum_of`. Algsaldo ja aruandeaasta tulemi sulgemiskanne jäävad välja. Eelmise aasta tulemi ülekanne võib jaotamata kasumi liikumistes olla nähtav.

### Üleandmine raamatupidajale

Korda võrdlust andmetega `worksheet.rik` ja valikuga `worksheet.handover=true`. Jäta välja `postings` ja `differences_only`. Lisa uuesti varasemad tõendiviited ja selgitused. Vaates on erinevuste järjekord, koondridade seosed, alg- ja lõppsaldode lähtekontod ja kuni viis suurimat jooksva perioodi näidiskannet lähterea kohta (`source_rows`), saldokinnitused (`inventory`), lisade küsimused ja vastused (`notes`), juhtkonna selgitused (`management`) ning järelkontrolli seis. Kontrolli alati ka puuduvaid tõendeid, aegunud selgitusi ja aastakontrolli eraldi tulemusi. Koondrea mõju näita ühe korra. Tööriist ei saada andmeid raamatupidajale.

### Saldod, hilisemad maksed ja juhtkonna selgitused

Palu näidata töölehe jaotist `preparation`. Selles on kontod, millel oli aasta jooksul liikumisi või mille alg- või lõppsaldo oli vastavas bilansiosas nullist erinev. Aasta tulemit ja puuduvaid kontosid kontrolli eraldi. Lisa näiteks järgmine objekt väljale `worksheet.preparation`. Asenda näidisandmed kontrollitud andmetega.

```json
{
  "company":"Näidis OÜ","from":"2025-07-01","to":"2026-06-30","confirmed":true,
  "balances":[{"account_id":1020,"closing_eur":920.14,"evidence":"Panga väljavõte 30.06.2026"}],
  "management":{"operations":"Ettevõte hooldas tarkvara.","plans":"Järgmisel aastal jätkub hooldusteenus."}
}
```

Vahe on tõendi summa miinus konto saldo töölehe märkidega. Kui summad erinevad, jääb kasumijaotuse ettepaneku tekst ära. Sobiva summa korral kontrolli ka tõendi sisu. Tegevusaruandes täienda juhtkonna selgitusi oluliste muutuste, investeeringute ja riskidega.

`followup` näitab praegu tasumata ja teadmata makseolekuga arveid ning 45 päeva jooksul pärast bilansipäeva nähtavaid makseseoseid. Järgmise lehe saamiseks kasuta `followup_offset` väärtusena välja `next_offset`. Tasutud arve võib seose puudumisel loendist välja jääda. Vaata aastakontrollis üle ka reskontro ja sidumata maksed.

Lightyeari puhul küsi `lightyear_portfolio_summary` aastavõrdlust valikuga `simulate_year`. Vaja on kogu majandusaasta tehinguid, eelneva päeva kinnitatud algseisu ja üht arvestusmeetodit. Kui kontrollitud algseis on hilisem, ei saa kogu aastat selle põhjal taastada. Võrdle deebet- ja kreeditkäivet kontode kaupa. Kontrolli eraldi ümberhindlust ja muid investeeringuid.

### Esitatud aruande järelkontroll

Lisa `worksheet.rik.stage` väärtusega `draft` eelvaate, `transferred` edastatud andmete või `filed` esitatud faili korral. Kui samas aruandes on müügitulu jaotus, lisa `rik.emtak` alla read kujul `{"code":"68201","amount":1200}`. Kontrolli, kas võimalikul ümberliigitusel on ka tehinguline alus. Sama euro mõju müügitulule, kasumile ja omakapitalile ära liida kokku. Ümarduse põhjust kontrolli algarvude ja vormi järgi. Edastamise järel kontrolli aruande olekut registris, enne kui midagi uuesti alustad.

## 5. Kontrolli enne esitamist

Kinnita aruandekategooria. Töölehe `report_contents` näitab seejärel valitud aruande osi ja `questions` lisasid: mis on kohustuslik, mis on kohustuslik siis, kui ettevõttel on selline asi või tehing, ja mis ei ole kohustuslike lisade nimekirjas. Väli `seen_in_books` ütleb, kas kontodelt paistis märke. Garantiisid, panti ja hilisemaid sündmusi sealt ei näe, neid küsitakse sinult. Väli `category_rule_et` selgitab kahe aasta reeglit: üks aasta üle piirmäärade jätab kategooria samaks, teine aasta järjest viib suuremasse kategooriasse. Nimekiri on miinimum ja kehtib tavalisele kontsernivälisele OÜ-le, kelle majandusaasta algas 2024. aastal või hiljem. Täismahus aruande täielikud nõuded on RTJ 15-s.

Vaata üle olulised hilisemad sündmused, tegevuse jätkuvus, seotud osapooled, jaotusotsus ja vajaduse korral audiitori kaasamine. Pärast viimast parandust võrdle aruannet uuesti. Tegevusaruande arvuline tekst ja kasumi jaotamise kavand vajavad juhatuse ülevaatust. Kontrolli allkirju ja esitamise lõppolekut aruandlusportaalis.

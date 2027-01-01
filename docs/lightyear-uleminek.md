# Lightyeari tehingud ja kuu koondkanne

## Mida pean Lightyearist alla laadima?

**Kui Lightyear on ühendatud, ütle näiteks „Tee ettevõtte novembri ostudest ja müükidest koondkande eelvaade“.** Assistent kontrollib esmalt õige konto tehinguid, sealhulgas hiljem arveldatud tehinguid. Kui andmetest piisab, ei pea sa faili alla laadima. Kui mõni tõend puudub, ütleb assistent, millise konto ja perioodi aruannet on vaja ning miks. Sobivat olemasolevat faili kasuta uuesti.

| Soov | Millised CSV-failid on vajalikud? |
|---|---|
| Saldo või tehingute vaatamine ühendatud kontol | Pole vaja |
| Lõppenud kuu ostude ja müükide koondkanne kontrollitud algseisuga (FIFO või kaalutud keskmine) | Pole vaja, kui Lightyear on ühendatud ja MCP andmed on täielikud |
| Ost varasema USD jäägi eest, müügist dollarite kontole jätmine või eraldi valuutavahetus | Pole vaja, kui Lightyear on ühendatud. Muidu konto väljavõte tänase päevani. |
| Dividendid, intressid, fondide väljamaksed või üksikkanded | Ühendatud kontol pole vaja, muidu konto väljavõte |
| Varem kirjendatud perioodi FIFO algseisu kontroll, kui viited korduvad või summad vajavad selgitust | Algne konto väljavõte (Account Statement) ning ühendatud konto täielik ajalugu. Kontrolliks on vaja ka ostupartii arvestust ja paranduste alusdokumente. |
| Ühendus või osa andmeid puudub, tehinguliiki ei saa automaatselt töödelda | Konto väljavõte. Kui ka see tehingut ei selgita, jääb kanne kontrolli. |
| Müügid, mille soetusmaksumus võetakse otse Lightyeari aruandest | Konto väljavõte ja sama konto ning perioodi kapitalitulu aruanne ettevõtte meetodiga (FIFO või kaalutud keskmine) |

**Esimesel korral** kontrolli ettevõtte arvestusmeetodit ja perioodile eelneva päeva positsioone. Programmis arvutamiseks on vaja allesjäänud koguseid ja bilansilisi väärtusi eurodes. FIFO puhul on tarvis eraldi ostupartiisid, kaalutud keskmise puhul piisab koondseisust ISIN-i kohta. Ühendatud konto korral arvutab assistent algseisu kogu tehinguajaloo põhjal. Võrdle koguseid Lightyeariga ja bilansilisi väärtusi pearaamatuga. Maakleri aruandest üksi ei piisa, kui ostutasud on soetusmaksumuses või väärtus on hiljem muutunud.

**Kinnita igal kontol arvestuse alguskuupäev**, ka siis, kui dollareid pole. Võrdle selle päeva lõpu dollarijääki ja selle väärtust eurodes oma raamatupidamisega. Vaata üle ka tehingud, millele assistent ei leidnud kannet. Algseisu kinnitamine ei tekita kannet. Programm kirjendab edaspidi ainult hilisemad tehingud. Kui kasutasid versiooni 0.64 või varasemat, vali vähemalt selle versiooni viimase kande kuupäev.

Dollari sularahajääk ja dollarites rahaturufondi jääk moodustavad ühe summa, mille keskmist soetushinda arvestatakse eurodes. Müügist laekunud dollarid lähevad samasse jääki. Järgmise ostu eel pole vaja dollareid uuesti vahetada.

**Järgmise kuu kirjendamisel** arvesta, et tehing võib nähtavale ilmuda kuni seitse päeva hiljem. Näiteks märtsi koondkande saab koostada 7. aprillil. Ühendatud kontolt loeb assistent uuesti ka eelmise perioodi kaks viimast nädalat. Kui kasutad CSV-d, võta väljavõte assistendi nimetatud päevast tänaseni. Ära lõika koondkande jaoks pikemast failist ridu välja. Kui fail lõpeb varem, saab assistent küsida väljavõtte koostamise kuupäeva (`statement_exported_on`).

[Lightyeari aruannete juhend](https://lightyear.com/et-ee/help/trading-and-investments/tax-and-statement) aitab leida õige konto aruanded. Veebis vali profiiliikoon → Seaded → Konto, mobiilis Tehingud → Aruanded. Kirjendamiseks vali CSV-vorming. Jäta alles algne failinimi.

- **Konto väljavõte** algab nimega `AccountStatement-LY-`.
- **Kapitalitulu aruanne** algab nimega `LightyearCapitalGainsStatement-`. Aruannet alla laadides saad valida FIFO või kaalutud keskmise. Vali ettevõtte meetod ja ära muuda faili nime: selle lõpus on `FIFO` või `AVERAGE_COST` ja ainult sealt on meetod näha. Kasumiaruanne ja kulude aruanne on teised dokumendid.

**Enne kinnitamist** kontrolli ettevõtet, kontot, tehinguid, valuutavahetusi ja saldosid. MCP konto pikk tunnus erineb väljavõtte lühikoodist. Esimesel korral kinnita nende vastavus. Säilita koos kandega tehingute loend, koondkande arvutus ja algseisu kontroll. CSV-s ja ühendatud kontol saab sama tehing sama viite. Kui andmed muutuvad, vaata uus eelvaade üle.

MCP ei edasta aruandefaile. Kui näed ainult PDF-valikut, kontrolli CSV võimalust teises rakenduses või küsi Lightyeari toest. Faililaiendi muutmine ei teisenda PDF-i CSV-ks.

## Kuidas jätkata juba kirjendatud perioodi järel?

> Võrdle eelmise kuu lõpus alles olnud FIFO ostupartiisid Lightyeari ja pearaamatuga. Näita eraldi tehinguid, mille viide kordub, ning kõiki summade erinevusi. Ära veel midagi salvesta.

Kui algseisu tavakontrollis jäävad vanad ostud või müügid ebaselgeks, saab assistent võrrelda algset väljavõtet, ühendatud konto kogu ajalugu ja registreeritud kandeid. Vali päev, mille lõpuks on tehingud arveldatud ning dollarites raha, säästude ja nende euroväärtuse jääk on null. Kontroll hõlmab euro- ja dollaritehinguid.

- Võrdle iga allesjäänud ostupartii viidet, kuupäeva, täpset kogust ja soetusmaksumust. Dollaritehingute puhul kontrolli ajaloolist euroväärtust ostude ja müükide arvestusest.
- Võrdle iga sisse- ja väljamakse summat, suunda ja päeva pangakandega. Selgita kuupäeva erinevust algdokumendi abil. See kontroll toetab eurodes pangaülekandeid.
- Võrdle iga seotud laekumise brutotulu, tasusid, kinnipeetud maksu ja laekunud summat. Kui tuluna kirjendati ainult netosumma ja väljavõttel on tasu, kontrolli selle alusdokumenti eraldi. Ilma kinnipeetud maksuta saab sellisel juhul võrrelda rahalaekumist. Eelvaade jätab tasu kirjendamise eraldi kontrollida.
- Kontrolli paranduste alusdokumente. Kui ühe müügi soetusmaksumus on ühe euro võrra liiga suur ja teise oma sama palju liiga väike, vajavad selgitust mõlemad.
- Kui samale investeerimiskontole on kirjendatud ka muude investeeringute tehinguid, kontrolli neid eraldi pangakannete järgi. Kui nende jääk läks vahepeal miinusesse, näitab eelvaade esimest sellist kuupäeva ja summat. Kontrolli põhjust enne algseisu kinnitamist.

Esimese võrdluse saab teha omaniku kinnitusteta. Alles pärast alusdokumentide kontrolli ja omaniku otsust saab algseisu koos FIFO partiidega salvestada. Varasemad kirjendid jäävad alles. Edaspidi loe sama konto ajalugu uuesti algusest. Kui andmed on muutunud, korda kontrolli.

Kui eelvaade või salvestatav ajalugu ületab mahupiiri, jääb algseis salvestamata. Võimaluse korral vali hilisem kuupäev, milleni on kõik tehingud kontrollitud. Ära jäta mahu vähendamiseks tehinguid ega tõendeid välja.

Kuu lõpus võrdle iga tehingut ja registreeritud kannet. Kui pärast algseisu kuupäeva läheb muude investeeringute jääk miinusesse, näitab võrdlus pearaamatu summat muutmata kujul. Uus ost ei peida varasemat puudujääki. Ära koosta võrdluse põhjal automaatselt paranduskannet.

## Millal minna üle koondkandele?

**Alusta järgmise täiskuu esimesest päevast**, kui muutub ainult kannete sagedus. Kui juulikuu esimesed ostud on juba eraldi kirjendatud, lõpeta juuli samal viisil ja alusta augustist. Jäta varasemad õiged kanded alles. Majandusaasta algus on mugav üleminekukoht, kui samal ajal tuleb niikuinii kontrollida aastaaruande saldosid.

[Raamatupidamise seaduse nõuded](https://www.riigiteataja.ee/akt/110072025003.pdf) lubavad koonddokumente ja nõuavad tehingute õigeaegset, jälgitavat kirjendamist. Sellest tuleneb võimalus muuta kirjendamise korraldust ka aasta sees. Seadus ei määra siin Lightyearile ühte kindlat intervalli. Kui aruande või deklaratsiooni tähtaeg eeldab varasemat kirjendamist, tee see varem. Programm ei koonda kogu aastat ühte kandesse.

## Enne üleminekut

1. Kontrolli, millist aruandevormi ja arvestuspõhimõtet ettevõte tegelikult kasutab. Ära otsusta seda ettevõtte nime, käibe ega käibemaksukohustuse järgi.
2. Vaata vähemalt ühe varasema tasulise ostu kannet ja võrdle seda ettevõtte arvestuspõhimõttega. Kui ostutasu käsitlus oli vale, kontrolli kõiki mõjutatud oste, müüke ja perioodilõpu väärtusi. Lahenda erinevused enne koondamise alustamist. Ära lisa juba müüdud väärtpaberite ostutasusid automaatselt allesoleva portfelli väärtusele.
3. Pane kirja ülemineku kuupäev, koondamise ulatus, tõendusdokumendid ja kontrollija. Muul ettevõtjal kui mikroettevõtjal tuleb kirjendamise kord kajastada raamatupidamise sise-eeskirjas. Ka mikroettevõtjal on mõistlik otsus säilitada.

### Sama ost kahe arvestusmeetodi puhul

Näide puudutab usaldusväärse turuhinnaga börsiaktsiaid Eesti finantsaruandluse standardi järgi. Aktsiad maksavad 1000 € ja otsene ostutasu on 5 €.

| Arvestus | Investeering deebetis | Ostutasu kuludes | Maaklerikonto kreeditis |
| --- | ---: | ---: | ---: |
| Mikroettevõtja lühendatud aastaaruanne, soetusmaksumus | 1005 € | 0 € | 1005 € |
| Õiglases väärtuses kajastatavad aktsiad | 1000 € | 5 € | 1005 € |

Kui 1005 € sisaldab juba ostutasu, ära liida 5 € uuesti. Soetusmaksumuse korral kontrolli ka vajadust vara alla hinnata. Õiglase väärtuse korral kontrolli aruandekuupäeva väärtust eraldi.

**Arvestuspõhimõtte muutus ja vea parandamine vajavad eraldi otsust.** Arvestuspõhimõtte muutuseks peab olema alus ja mõju arvestatakse üldjuhul tagasiulatuvalt. Varasema vea puhul sõltub parandamise viis muu hulgas olulisusest ja mõjutatud perioodist. Uue majandusaasta algus ei kõrvalda varasemat viga. Vali [Rahandusministeeriumi juhenditest](https://www.fin.ee/finantspoliitika-valissuhted/arvestusvaldkond/raamatupidamise-toimkond) aruandeperioodi algusele vastav redaktsioon. 2026. aastal alanud perioodi puhul vt RTJ 1 punktid 69–73 ja 79–85 ning RTJ 3 punktid 9–12.

## Kuidas mõjutavad välisdividendid ettevõtte enda dividendimakset?

Kui OÜ sai välisaktsiatelt dividende ja osalus maksjas jäi alla 10%, võib välismaal kinni peetud tulumaks vähendada OÜ enda dividendimakse tulumaksu. Kontrolli maksja riiki, maksulepingu piirmäära ja seda, kui palju maksu on juba arvesse võetud. Küsi kinnipeetud maksu kohta maksuhalduri või maksu kinni pidaja tõend. Üksnes Lightyeari tehingureast ei pruugi piisata.

Kontrolli tulu saamise kuu TSD lisa 7 osa Ib. Hilisema tõendi puhul järgi [MTA juhist](https://www.emta.ee/ariklient/maksud-ja-tasumine/tulumaks-ja-sotsiaalmaks/deklaratsiooni-tsd-esitamine/valisriigist-saadud-tulud). Kui osalus oli vähemalt 10%, kontrolli eraldi maksuvabastuse tingimusi. Erista aktsiadividendid fondi väljamaksetest ja intressidest.

Programm ei vähenda dividendimakse maksusummat automaatselt. Enne oma väljamakse kinnitamist võrdle arvutust TSD-ga.

## Kui kontol on ka dollareid, müüke või dividende

> Kontrolli Lightyeari väljavõtet. Kui võtame soetusmaksumuse maakleri aruandest, võrdle ka kapitalitulu aruannet. Näita kuude kaupa ostud, müügid, tasud, dollarisaldo kasutus ja kontrollimist vajavad read. Ära veel midagi kirjenda.

Kasuta ühendatud kontot või algset väljavõtet. Programm küsib ühe korra, kas ostutasu läheb aktsia soetusmaksumusse (`efs_micro_abridged_cost`) või kuludesse (`efs_fair_value`), ja salvestab vastuse esimese kinnitatud kirjendamisega. Hiljem ei ole `reporting_method` vaja lisada. Kui ettevõte muudab käsitlust, ütle assistendile, mis päevast ja miks. Varasemad kanded ja ostupartiid jäävad siis muutmata. Üksikkannete puhul vaata üle iga kande summa ja kontod. Koondkande jaoks lisa `monthly_mixed` ning võrdle iga tehingut ja kuu kogusummasid alusandmetega.

Ostuks võib kasutada varem kontol olnud dollareid kas täielikult või koos juurde vahetatud summaga. Kontrolli algsaldot dollarites, selle väärtust eurodes ja varasemaid liikumisi. Soetusmaksumuse meetodil on müükide jaoks vaja kontrollitud algpartiisid ja ostutasusid.

Võrdle võimaluse korral ordereid ja tasusid ka Lightyeari MCP kaudu. Kontrolli sisse- ja väljamakseid ning rahaturufondide liikumisi eraldi. Dividendide ja muude väljamaksete eelvaate annab `book_lightyear_distributions`. Eurode ja dollarite vahetus kirjendatakse eraldi: kande saab vahetuse tasu, dollarid lähevad jääki. Ühe ostu jaoks tehtud vahetuse tasu läheb samasse kohta kui ostutasu: soetusmaksumuse meetodil aktsia hinda, õiglase väärtuse meetodil kuludesse. Dollarite puhul kuulub tasu ostule siis, kui vahetusele järgneb samal või järgmisel sekundil täpselt üks dollarites aktsiaost. Kui vahetasid rohkem dollareid, kui ost maksis, läheb aktsia hinda ainult ostu osa tasust. Muul juhul on tasu kulu ja ebaselge juhtumi põhjus on eelvaates. Kui dollareid oli kontol ostuks liiga vähe ja vahetust väljavõttel pole, jääb ost ootele, kuni puuduv vahetus on leitud. Rahaturufondis olevad dollarid loevad alles pärast fondiosakute müüki. Kuni versioonini 0.64 võis vahetus sisalduda ostu või müügi kandes.

## FIFO või liikuv kaalutud keskmine

Aruandekuupäeval võrdle dollarisaldo väärtust eurodes pearaamatuga. Pärast tehingute ja tulukannete kinnitamist saad teha USD ümberhindluse tööriistaga `book_lightyear_fx_revaluation`. Kui kursivahet ei teki, salvestatakse ainult hindamiskuupäev.

Kõigil sama ettevõtte Lightyeari kontodel kasutatakse üht väärtpaberite soetusmaksumuse arvestusmeetodit. Põhjendatud muudatust saab teha majandusaasta esimesest päevast. Kui partiid on teada, pole ainult meetodi muutmise tõttu uut algseisu vaja. Kui seni võeti müüdud väärtpaberite maksumus maakleri aruandest ja soovid edaspidi kasutada arvutatud maksumust, kinnita uus algseis koos partiidega.

> Koosta veebruari ostudest, müükidest ja seotud valuutavahetustest üks koondkande eelvaade. Kasuta meie arvestuspõhimõtete kohast liikuvat kaalutud keskmist. Näita iga müügi arvestust ja kuu lõpu positsioone. Ära veel midagi kirjenda.

Kui ostsid ühe aktsia 10 ja teise 30 euro eest ning müüd ühe, läheb FIFO korral maha 10 eurot ja kaalutud keskmise korral 20 eurot. Näites on ostutasud juba arvesse võetud. Meetod valitakse ettevõtte arvestuspõhimõtete järgi. USD raha keskmine kurss arvutatakse väärtpaberitest eraldi.

Vali õige Lightyeari konto ja lõppenud kuu. Allolev näide sobib ainult siis, kui ettevõte on kogused, tasud, väärtuse muutused ja väljavõtte täielikkuse üle kontrollinud. `carrying_cents` on allesjäänud koguse bilansiline väärtus eurosentides. FIFO puhul sisesta iga ISIN-i partiid vanimast alates, ka ühe päeva piires. Kaalutud keskmise puhul võib anda ühe koondrea iga ISIN-i kohta.

```json
{
  "reporting_method": "efs_micro_abridged_cost",
  "monthly_mixed": {
    "month": "2026-02",
    "reconciliation_id": "LY-202601",
    "balances_and_fees_reconciled": true,
    "complete_statement_confirmed": true
  },
  "cost_basis": {
    "method": "weighted_average",
    "as_of": "2026-01-31",
    "reconciliation_id": "LY-202601",
    "balances_and_fees_reconciled": true,
    "complete_statement_confirmed": true,
    "lots": [
      {"isin":"US0079031078","reference":"OR-A","acquired_on":"2025-11-05","quantity":"2","carrying_cents":4000}
    ]
  }
}
```

FIFO jaoks kasuta `"method": "fifo"` ja tegelikke ostupartiisid. Ära anna `cost_basis` kõrval maakleri FIFO-faili ega jäta tehinguid filtriga välja. Kui soovid üksikkandeid, jäta `monthly_mixed` ära. Kahe meetodi vahetamiseks tuleb eraldi hinnata varasemate kannete mõju.

Vaata üle kõik `month.rows` read. Kui nimekirjal on mitu lehekülge, küsi neid järjest valikuga `monthly_page`. Kontrolli, et igal lehel oleks sama `details_sha256` ja samad koondsummad. Säilita nimekiri koos kande tunnusega. Programm kasutab salvestatud algseisu ja hilisemaid tehinguid järgmisel korral uuesti. Pärast aktsiate jagunemist, ülekannet, allahindlust või muud väljavõttest puuduvat muutust kinnita uus algseis. Tühja algseisu tohib kasutada ainult siis, kui positsioone tõesti polnud.

## Näide üleminekust 1. juulil

**30. juuni seisuga** võrdle Lightyeari väljavõtet, väärtpaberite detailarvestust ja pearaamatut. Kontrolli iga valuuta raha jääki, iga ISIN-i kogust ja bilansilist väärtust, ostu- ja müügitasusid, pooleliolevaid arveldusi ning väärtuse muutusi. Lahenda erinevused, topeltkirjed ja lõpetamata mustandid. Säilita võrdlus koos tõendite ja kinnitaja nimega. Näites on võrdluse tunnus `LY-202606`.

**Alates 7. augustist** kasuta ühendatud kontot või anna assistendile tänaseni ulatuv algne CSV-fail. Näidispäring sobib pärast saldode tegelikku kontrollimist.

> Koosta juuli Lightyeari ostude koondkande eelvaade. Kasutame mikroettevõtja lühendatud aastaaruannet. Juuni lõpp on kontrollitud, võrdluse tunnus on LY-202606. Väljavõte on täielik ja kõik tehingud on eurodes tehtud börsiaktsiate ostud. Näita iga ostu, tasu ja koondkannet. Ära veel midagi kirjenda.

Esimesel üleminekul lisa tööriista `book_lightyear_trades` tavapärastele kontoandmetele järgmine valik. Kasuta päris võrdluse tunnust. Kinnitused eeldavad omaniku kontrolli.

```json
{
  "dry_run": true,
  "reporting_method": "efs_micro_abridged_cost",
  "monthly_mixed": {
    "month": "2026-07",
    "complete_statement_confirmed": true,
    "reconciliation_id": "LY-202606",
    "balances_and_fees_reconciled": true
  }
}
```

Õiglase väärtuse meetodi korral kasuta `efs_fair_value`. Lisa ka `lightyear_account`, konto andmed (`mcp_activity` või algne väljavõte) ning investeeringu- ja maaklerikonto. Programm kontrollib varasemaid kandeid. Saldode sisulise võrdluse teeb kasutaja või raamatupidaja.

**Enne kinnitamist** võrdle iga orderi kuupäeva, viidet, ISIN-i, kogust ja summasid Lightyeari andmetega. Kontrolli, et maaklerikonto vähenemine vastaks ostude ja tasude kogusummale. Anna eraldi luba mustandi loomiseks ja seejärel kinnitamiseks. Hoia tehingute nimekiri ja kande tunnus koos.

## Kui programm peatub

- Kui mõni kanne on tehtud käsitsi või seda on hiljem muudetud, küsib assistent, milliseid tehinguid see sisaldab. Kontrolli kuupäeva, kontosid, summasid ja võimalikke teisi kandeid. Summa kokkulangemine üksi ei tõenda, et tehing on kirjendatud.
- Kui mõni dollarites tehing vajab kontrolli, ootavad sellest sõltuvad hilisemad ostud ja valuutavahetused. Väärtpaberite puhul ootavad ka sama väärtpaberi hilisemad müügid. Lahenda esmalt varaseim erinevus.
- Müügi eel kontrolli tegelikku bilansilist väärtust koos võimalike ostutasude ja ümberhindlustega. Maakleri aruanne üksi ei pruugi seda näidata.
- Teise arvutisse kolimisel lõpeta pooleliolevad toimingud. Kui kande loomine jäi vastuseta, kontrolli e-arveldajast, kas kanne tekkis. Kinnita selle puudumist alles pärast kontrolli. Andmete ülekandmisel asendatakse konto algseis ja vastused, tehingute loend ning ettevõtte arvestusmeetodi perioodid koos. Säilita ka algdokumendid.

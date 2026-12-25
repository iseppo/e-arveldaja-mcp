# Lightyeari tehingud ja kuu koondkanne

## Mida pean Lightyearist alla laadima?

**Kui Lightyear on ühendatud, ütle näiteks „Tee ettevõtte novembri ostudest ja müükidest koondkande eelvaade“.** Assistent kontrollib esmalt õige konto tehinguid, sealhulgas hiljem arveldatud tehinguid. Kui andmetest piisab, ei pea sa faili alla laadima. Kui mõni tõend puudub, ütleb assistent, millise konto ja perioodi aruannet on vaja ning miks. Sobivat olemasolevat faili kasuta uuesti.

| Soov | Millised CSV-failid on vajalikud? |
|---|---|
| Saldo või tehingute vaatamine ühendatud kontol | Pole vaja |
| Lõppenud kuu ostude ja müükide koondkanne kontrollitud algseisuga (FIFO või kaalutud keskmine) | Pole vaja, kui Lightyear on ühendatud ja MCP andmed on täielikud |
| Ost varasema USD jäägi eest, müügist dollarite kontole jätmine või eraldi valuutavahetus | Pole vaja, kui Lightyear on ühendatud. Muidu kuu konto väljavõte. |
| Dividendid, intressid, fondide väljamaksed või üksikkanded | Konto väljavõte |
| Ühendus või osa andmeid puudub, tehinguliiki ei saa automaatselt töödelda | Konto väljavõte. Kui ka see tehingut ei selgita, jääb kanne kontrolli. |
| Müügid, mille soetusmaksumus võetakse otse Lightyeari aruandest | Konto väljavõte ja sama konto ning perioodi kapitalitulu aruanne ettevõtte meetodiga (FIFO või kaalutud keskmine) |

**Esimesel korral** kontrolli ettevõtte arvestusmeetodit ja perioodile eelneva päeva positsioone. Programmis arvutamiseks on vaja allesjäänud koguseid ja bilansilisi väärtusi eurodes. FIFO puhul on tarvis eraldi ostupartiisid, kaalutud keskmise puhul piisab koondseisust ISIN-i kohta. Puuduvad algandmed taasta varasematest väljavõtetest ja raamatupidamisest. Maakleri aruandest üksi ei piisa, kui ostutasud on soetusmaksumuses või väärtus on hiljem muutunud.

**Kui kontol on dollareid**, peab programm nende kohta üht jääki keskmise soetushinnaga. Kui andmed algavad konto esimesest sissemaksest ja dollareid alguses ei olnud, seab programm algseisu ise. Muul juhul näitab ta väljavõtte jääki ja küsib sinult üks kord kinnitust. Kui kasutasid programmi juba varem, jäävad senised kanded samaks ja uus arvestus algab viimasest kirjendatud päevast. Kui annad iga kuu eraldi faili, hinda enne järgmist kuud eelmise kuu lõpu dollarid ümber.

Kui oled alustanud FIFO või kaalutud keskmisega partiiarvestust, jätka seda ka kuudel, kus ainult ostad. Vahepealsete kannete puudumisel või investeeringu konto või dimensiooni muutmisel kontrolli algseis uuesti ning säilita paranduse ja uue võrdluse eraldi viited.

**Iga järgmise kuu järel** vali sama ettevõtte õige konto ja kogu lõppenud kalendrikuu, näiteks 1.–30. november. Kui kasutad koondkandeks CSV-d, on vaja täpselt selle kuu algset faili. Ära lõika aasta väljavõttest ridu välja. Üksikkannete puhul võib kasutada pikemat perioodi, kui algseis ja varasemad kanded sellega sobivad. Võrdle eelmise perioodi lõppseisu pearaamatuga ja arvesta vahepealseid muutusi.

[Lightyeari aruannete juhend](https://lightyear.com/et-ee/help/trading-and-investments/tax-and-statement) aitab leida õige konto aruanded. Veebis vali profiiliikoon → Seaded → Konto, mobiilis Tehingud → Aruanded. Kirjendamiseks vali CSV-vorming. Jäta alles algne failinimi.

- **Konto väljavõte** algab nimega `AccountStatement-LY-`.
- **Kapitalitulu aruanne** algab nimega `LightyearCapitalGainsStatement-`. Aruannet alla laadides saad valida FIFO või kaalutud keskmise. Vali ettevõtte meetod ja ära muuda faili nime: selle lõpus on `FIFO` või `AVERAGE_COST` ja ainult sealt on meetod näha. Kasumiaruanne ja kulude aruanne on teised dokumendid.

**Enne kinnitamist** kontrolli ettevõtet, kontot, tehinguid, valuutavahetusi ja saldosid. MCP konto pikk tunnus erineb väljavõtte lühikoodist. Esimesel korral kinnita nende vastavus. Säilita koos kandega tehingute loend, koondkande arvutus ja algseisu kontroll. MCP põhjal loodud viited on kohalikud. Assistent küsib andmed enne salvestamist uuesti. Muudatuse korral vaata uus eelvaade üle. Kui eelmise kuu lõppseis muutus näiteks aktsiate jagunemise tõttu, lisa paranduse alusdokumendi viide (`adjustment_id`) ja uue võrdluse viide (`reconciliation_id`).

MCP ei edasta aruandefaile. Kui näed ainult PDF-valikut, kontrolli CSV võimalust teises rakenduses või küsi Lightyeari toest. Faililaiendi muutmine ei teisenda PDF-i CSV-ks.

## Millal minna üle koondkandele?

**Alusta järgmise täiskuu esimesest päevast**, kui muutub ainult kannete sagedus. Kui juulikuu esimesed ostud on juba eraldi kirjendatud, lõpeta juuli samal viisil ja alusta augustist. Jäta varasemad õiged kanded alles. Majandusaasta algus on mugav üleminekukoht, kui samal ajal tuleb niikuinii kontrollida aastaaruande saldosid.

[Raamatupidamise seaduse §-d 4, 6, 7 ja 11](https://www.riigiteataja.ee/akt/110072025003.pdf) lubavad koonddokumente ja nõuavad tehingute õigeaegset, jälgitavat kirjendamist. Sellest tuleneb võimalus muuta kirjendamise korraldust ka aasta sees. Seadus ei määra siin Lightyearile ühte kindlat intervalli. Kui aruande või deklaratsiooni tähtaeg eeldab varasemat kirjendamist, tee see varem. Programm ei koonda kogu aastat ühte kandesse.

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

Anna kaasa algne väljavõte. Vali tööriistas `book_lightyear_trades` kinnitatud `reporting_method` ja `monthly_register: true`. Jäta `monthly_eur_buys` välja. Register näitab plaanitud üksikkannete deebetit ja kreeditit kontode ning dimensioonide kaupa. Kui osa toiminguid ebaõnnestub, vaata iga rea tulemust. Registri summasid uuesti ei kirjendata.

Ostuks võib kasutada varem kontol olnud dollareid kas täielikult või koos juurde vahetatud summaga. Kontrolli algsaldot dollarites, selle väärtust eurodes ja varasemaid liikumisi. Soetusmaksumuse meetodil on müükide jaoks vaja kontrollitud algpartiisid ja ostutasusid.

Võrdle võimaluse korral ordereid ja tasusid ka Lightyeari MCP kaudu. Kontrolli sisse- ja väljamakseid ning rahaturufondide liikumisi eraldi. Dividendide ja muude väljamaksete eelvaate annab `book_lightyear_distributions`. Eurode ja dollarite vahetus kirjendatakse eraldi: kande saab vahetuse tasu, dollarid lähevad jääki. Kuni versioonini 0.64 võis vahetus sisalduda ostu või müügi kandes.

## FIFO või liikuv kaalutud keskmine

Kui kasutad varem kontol olnud dollareid ja annad iga kuu eraldi faili, kontrolli enne järgmist kuud USD jääki. Esimesel korral on vaja kinnitatud algseisu. Pärast kuu kannete kinnitamist tee kuu lõpu USD ümberhindlus tööriistaga `book_lightyear_fx_revaluation`. Nii algab järgmine väljavõte täpselt pärast viimast kontrollitud seisu. Puuduva perioodi korral taasta ajalugu algdokumentidest.

Arvestusmeetodi valik jääb ajalukku. Kui samal ettevõttel on mitu Lightyeari kontot, võib sama kuu teine koondkanne jääda kattuvuse kontrolli taha. Kontrolli varem kirjendatud tehinguid ja nende seost kontodega. Ära kustuta ajalugu ega muuda viiteid kontrolli vältimiseks.

> Koosta veebruari ostudest, müükidest ja seotud valuutavahetustest üks koondkande eelvaade. Kasuta meie arvestuspõhimõtete kohast liikuvat kaalutud keskmist. Näita iga müügi arvestust ja kuu lõpu positsioone. Ära veel midagi kirjenda.

Kui ostsid ühe aktsia 10 ja teise 30 euro eest ning müüd ühe, läheb FIFO korral maha 10 eurot ja kaalutud keskmise korral 20 eurot. Näites on ostutasud juba arvesse võetud. Meetod valitakse ettevõtte arvestuspõhimõtete järgi. USD raha keskmine kurss arvutatakse väärtpaberitest eraldi.

Kasuta tervet ühe kuu originaalfaili ja märgi Lightyeari konto. Allolev näide sobib ainult siis, kui ettevõte on kogused, tasud, väärtuse muutused ja väljavõtte täielikkuse üle kontrollinud. `carrying_cents` on allesjäänud koguse bilansiline väärtus eurosentides. FIFO puhul sisesta iga ISIN-i partiid vanimast alates, ka ühe päeva piires. Kaalutud keskmise puhul võib anda ühe koondrea iga ISIN-i kohta.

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

Kontrolli `mixed_summary` ridu ning säilita need koos väljavõtte ja kande tunnusega. Pärast kirjendamist ja saldode kontrolli kasuta `cost_basis.closing_lots` järgmise kuu algseisuna. Aktsiate jagunemine, ülekanne, allahindlus või ümberhindlus tuleb enne jätkamist eraldi arvesse võtta. Tühja algseisu tohib kasutada ainult siis, kui positsioone tõesti polnud.

## Näide üleminekust 1. juulil

**30. juuni seisuga** võrdle Lightyeari väljavõtet, väärtpaberite detailarvestust ja pearaamatut. Kontrolli iga valuuta raha jääki, iga ISIN-i kogust ja bilansilist väärtust, ostu- ja müügitasusid, pooleliolevaid arveldusi ning väärtuse muutusi. Lahenda erinevused, topeltkirjed ja lõpetamata mustandid. Säilita võrdlus koos tõendite ja kinnitaja nimega. Näites on võrdluse tunnus `LY-202606`.

**Pärast 31. juulit** kasuta ühendatud kontot või anna assistendile originaalne täiskuu CSV. Näidispäring sobib pärast saldode tegelikku kontrollimist.

> Koosta juuli Lightyeari ostude koondkande eelvaade. Kasutame mikroettevõtja lühendatud aastaaruannet. Juuni lõpp on kontrollitud, võrdluse tunnus on LY-202606. Väljavõte on täielik ja kõik tehingud on eurodes tehtud börsiaktsiate ostud. Näita iga ostu, tasu ja koondkannet. Ära veel midagi kirjenda.

Esimesel üleminekul lisa tööriista `book_lightyear_trades` tavapärastele kontoandmetele järgmine valik. Kasuta päris võrdluse tunnust. Kinnitused eeldavad omaniku kontrolli.

```json
{
  "dry_run": true,
  "monthly_eur_buys": {
    "month": "2026-07",
    "reporting_method": "efs_micro_abridged_cost",
    "complete_statement_confirmed": true,
    "listed_equities_confirmed": true,
    "transition": {
      "through": "2026-06-30",
      "reconciliation_id": "LY-202606",
      "balances_and_fees_reconciled": true
    }
  }
}
```

Õiglase väärtuse meetodi korral kasuta `efs_fair_value`. Lisa ka `lightyear_account`, sama konto algne väljavõte ning investeeringu- ja maaklerikonto. Programm kontrollib varasemaid kandeid ja salvestab võrdluse tunnuse. Saldode sisulise võrdluse teeb kasutaja või raamatupidaja.

**Enne kinnitamist** võrdle iga orderi kuupäeva, viidet, ISIN-i, kogust ja summasid algfailiga. Kontrolli, et maaklerikonto vähenemine vastaks ostude ja tasude kogusummale. Anna eraldi luba mustandi loomiseks ja seejärel kinnitamiseks. Hoia originaalväljavõte, `monthly_summary` ja kande tunnus omavahel seotuna. Augustis kasuta sama arvestusmeetodit ja jäta `transition` ära.

## Kui programm peatub

- Valik `monthly_eur_buys` sobib kuule, mille kogu väljavõte sisaldab ainult otse eurodes tehtud börsiaktsiate oste. Segakuu korral kasuta `monthly_mixed`. Ära lõika neid ridu algfailist välja.
- Kui kogu ostunimekiri ei mahu eelvaatesse, ära kinnita valimit. Varasem USD positsioon, lõpetamata kanne, muudetud väljavõte või vastuoluline arvestusmeetod võib samuti vajada käsitsi kontrolli.
- Müügi eel kontrolli tegelikku bilansilist väärtust koos võimalike ostutasude ja ümberhindlustega. Maakleri aruanne üksi ei pruugi seda näidata.
- Teise arvutisse kolimisel lõpeta pooleliolevad toimingud. Ettevõtte andmeeksport sisaldab tehinguajalugu. Impordi see tühja ajalukku ja säilita ka algdokumendid. Ära kustuta varasemat ajalugu blokeeringu eemaldamiseks.

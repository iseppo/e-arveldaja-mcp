/** The European Commission's check of an EX number: whether and in which member states the exemption applies on the day of the query. */
export const EX_NUMBER_CHECK_URL = "https://ec.europa.eu/taxation_customs/sme-verification";

const EX_NUMBER_CHECK_ET = `Kontrolli numbrit Euroopa Komisjoni tööriistaga (${EX_NUMBER_CHECK_URL}): see näitab, millises riigis vabastus päringu päeval kehtib. Varasema arve puhul küsi tarnijalt, mis kuupäevast see Eestis kehtib. Kui vabastus algas kuu keskel, tuleb enne seda saadud või makstud teenuselt käibemaks arvestada.`;
const EX_NUMBER_CHECK_EN = `check the number at ${EX_NUMBER_CHECK_URL} (it shows in which member states the exemption applies on the day of the query, so for an earlier invoice also ask the supplier from which date it applies in Estonia)`;

/** A supplier number ending with EX: exempt only when the supplier applies the EU small-business scheme in Estonia. */
export const EX_SUPPLIER_TEXTS = {
  exception: `Erand: registreerimiskohustust ei teki, kui teise liikmesriigi tarnija rakendab ELi väikeettevõtja maksuvabastust Eestis ja tema registreerimisnumber lõpeb tähtedega "EX" (KMS § 21 lg 1, § 19 lg 1¹). Ainult EX-numbrist ei piisa: vabastus võib kehtida mõnes teises riigis. ${EX_NUMBER_CHECK_ET}`,
  note: `Tarnija number lõpeb "EX" (ELi väikeettevõtja erikord). Kui ostsid temalt teenuse, mille käibemaksu peaks muidu arvestama ostja (KMS § 10 lg 5, nt tarkvara või konsultatsioon), siis jääb see kohustus ära ainult juhul, kui tarnija rakendab seda maksuvabastust Eestis (KMS § 3 lg 7, § 21 lg 1). ${EX_NUMBER_CHECK_ET} Kirjendamist see ei peata.`,
  review: `The supplier's number ends with EX (EU small-business scheme). No VAT is due only if the supplier applies that exemption in Estonia (KMS § 21 lg 1, § 19 lg 1¹); the number may be valid in another country only. Have the owner ${EX_NUMBER_CHECK_EN}, then: supplier_classifications [{clients_id, classification: "excluded"}] only if it applied in Estonia on the service or payment date (KMS § 11) of every invoice of this supplier in the month, "counts" if on none of them and this is a KMS § 10 lg 5 service. The answer covers all of the supplier's invoices of the month: if the exemption started or ended during it, give no classification and work out this supplier's VAT by hand.`,
  registration: `Not in the estimate: these suppliers have a number ending with EX. If a KMS § 10 lg 5 service was bought from one, registration is not required for it only if the supplier's exemption applied in Estonia; have the owner ${EX_NUMBER_CHECK_EN}. Goods follow the separate goods threshold, where purchases under this exemption do not count (KMS § 21 lg 2).`,
} as const;

/** The limited VAT number must not be given for goods from another member state. */
export const LIMITED_NUMBER_GOODS_WARNING =
  "Kui registreerisid end teenuste tõttu ega maksa käibemaksu teisest liikmesriigist ostetud kaubalt (kuni 10 000 € aastas), ära kasuta seda numbrit kauba ostmisel: muidu tuleb käibemaksu maksta ka kaubalt (KMS § 25 lg 2–3). Aktsiisikaubale ja uuele transpordivahendile see vabastus ei kehti. Kui ostad samalt müüjalt nii teenuseid kui ka kaupa, ära salvesta numbrit konto üldseadetesse, vaid kasuta kauba jaoks eraldi kontot või küsi nõu EMTA-lt.";

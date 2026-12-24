/** A supplier number ending with EX: exempt only when the supplier applies the EU small-business scheme in Estonia. */
export const EX_SUPPLIER_TEXTS = {
  exception: "Erand: registreerimiskohustust ei teki, kui teise liikmesriigi tarnija rakendab ELi väikeettevõtja maksuvabastust Eestis ja tema registreerimisnumber lõpeb tähtedega \"EX\" (KMS § 21 lg 1, § 19 lg 1¹). Ainult EX-numbrist ei piisa: vabastus võib kehtida mõnes teises riigis. Küsi tarnijalt, kas see kehtib Eestis.",
  note: "Tarnija number lõpeb \"EX\" (ELi väikeettevõtja erikord). Käibemaksu ei tule arvestada ja registreerimiskohustust ei teki ainult siis, kui tarnija rakendab seda maksuvabastust Eestis (KMS § 21 lg 1). Küsi seda tarnijalt. Kirjendamist see ei peata.",
  review: "The supplier's number ends with EX (EU small-business scheme). No VAT is due only if the supplier applies that exemption in Estonia (KMS § 21 lg 1, § 19 lg 1¹); the number may be valid in another country only. Have the owner ask the supplier, then: supplier_classifications [{clients_id, classification: \"excluded\"}] if it applies in Estonia, \"counts\" if not and this is a KMS § 10 lg 5 service.",
} as const;

/** The limited VAT number must not be given for goods from another member state. */
export const LIMITED_NUMBER_GOODS_WARNING =
  "Ära kasuta seda numbrit teisest liikmesriigist kauba ostmisel. Kauba soetamisel kehtib 10 000 € piirmäär ainult siis, kui sa seda numbrit kauba ostmisel ei kasuta; muidu tuleb käibemaksu maksta ka kaubalt (KMS § 25 lg 2–3). Kui ostad samalt müüjalt nii teenuseid kui ka kaupa, ära salvesta numbrit konto üldseadetesse, vaid kasuta kauba jaoks eraldi kontot või küsi nõu EMTA-lt.";
